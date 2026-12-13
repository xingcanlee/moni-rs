//! Persistent state lives in SQLite; live connection state survives hibernation in attachments.

mod alerts;
mod appearance;
mod connections;
mod data;
mod schema;
mod servers;
mod updates;

use std::{
    cell::{Cell, RefCell},
    collections::HashMap,
    time::Duration,
};

use moni_protocol::api::{ApiErrorCode, LoginRequest, MetricsFrame, Traffic};
use serde::{Deserialize, Serialize};
use worker::*;

use crate::{
    auth::{self, H_ADMIN, now_ms},
    error, logic,
};

const TAG_AGENT: &str = "agent";
const TAG_DASH: &str = "dash";
const TAG_PUBLIC: &str = "public";
const ALARM_PERIOD_MS: i64 = 30_000;

#[derive(Serialize, Deserialize, Clone)]
#[serde(tag = "role", rename_all = "snake_case")]
#[allow(clippy::large_enum_variant)]
enum Attachment {
    Agent(AgentConn),
    Dash {
        closing: bool,
        expires_ms: Option<i64>,
    },
}

#[derive(Serialize, Deserialize, Clone)]
struct AgentConn {
    server_id: String,
    last_seen_ms: i64,
    closing: bool,
    latest: Option<MetricsFrame>,
    parse_warn_ms: Option<i64>,
    pending: HashMap<String, i64>,
    pending_warn_ms: Option<i64>,
    traffic_month: CachedTraffic,
    report_interval_s: u32,
    report_grace_until_ms: Option<i64>,
    hello_received: bool,
    edge_country: Option<String>,
    update_repo: Option<String>,
    update_sent_job_id: Option<String>,
    update_sent_ms: Option<i64>,
    update_attempts: u8,
}

// Attachments use JS numbers; serializing a u64 above 2^53 through workers-rs fails.
#[derive(Serialize, Deserialize, Clone)]
struct CachedTraffic {
    rx_bytes: f64,
    tx_bytes: f64,
    since_ms: i64,
}

impl From<CachedTraffic> for Traffic {
    fn from(value: CachedTraffic) -> Self {
        Self {
            rx_bytes: value.rx_bytes as u64,
            tx_bytes: value.tx_bytes as u64,
            since_ms: value.since_ms,
        }
    }
}

fn tag_for(id: &str) -> String {
    format!("server:{id}")
}

fn agent_conn(ws: &WebSocket) -> Option<AgentConn> {
    match ws.deserialize_attachment().ok().flatten() {
        Some(Attachment::Agent(conn)) => Some(conn),
        _ => None,
    }
}

fn save(ws: &WebSocket, conn: AgentConn) -> Result<()> {
    ws.serialize_attachment(Attachment::Agent(conn))
}

#[durable_object]
pub struct Hub {
    state: State,
    env: Env,
    login_failures: RefCell<logic::LoginFailures>,
    rules_cache: RefCell<Option<Vec<moni_protocol::api::AlertRule>>>,
    alarm_check_ms: Cell<Option<i64>>,
    offline_traffic: RefCell<HashMap<String, CachedTraffic>>,
    week_cache: RefCell<HashMap<String, (i64, Vec<moni_protocol::api::HistoryPoint>)>>,
}

impl DurableObject for Hub {
    fn new(state: State, env: Env) -> Self {
        let hub = Self {
            state,
            env,
            login_failures: RefCell::default(),
            rules_cache: RefCell::default(),
            alarm_check_ms: Cell::new(None),
            offline_traffic: RefCell::default(),
            week_cache: RefCell::default(),
        };
        if schema::migrate(&hub.state.storage()).is_err() {
            console_error!("Hub schema migration failed");
        } else if hub.rules().is_err() {
            console_error!("Hub alert rule loading failed");
        }
        hub
    }

    async fn fetch(&self, req: Request) -> Result<Response> {
        if let Err(err) = schema::ready(&self.state.storage().sql()) {
            return error::finish(Err(err));
        }
        let is_test = req.path() == "/api/alerts/test";
        let result = self.route(req).await;
        if !is_test && let Err(error) = self.dispatch_notifications() {
            console_error!("Hub notification dispatch failed: {}", error);
        }
        error::finish(result)
    }

    async fn websocket_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        self.handle_message(ws, message).await
    }

    async fn websocket_close(
        &self,
        ws: WebSocket,
        _code: usize,
        _reason: String,
        _clean: bool,
    ) -> Result<()> {
        self.on_disconnect(&ws)?;
        ws.close(Some(1000), None::<&str>)
    }

    async fn websocket_error(&self, ws: WebSocket, _error: Error) -> Result<()> {
        self.on_disconnect(&ws)?;
        ws.close(Some(1011), Some("connection error"))
    }

    async fn alarm(&self) -> Result<Response> {
        // Reschedule before fallible work so a bad row or connection cannot stop maintenance.
        if schema::ready(&self.state.storage().sql()).is_err() {
            self.state
                .storage()
                .set_alarm(Duration::from_secs(300))
                .await?;
            return Response::from_json(&"schema unavailable");
        }
        self.expire_dashboards(None);
        let had_agents = self.has_agents();
        let scheduled = match self.schedule_alarm().await {
            Ok(()) => true,
            Err(error) => {
                console_error!("Hub alarm scheduling failed: {}", error);
                false
            }
        };
        let now = now_ms();
        for ws in self.state.get_websockets_with_tag(TAG_AGENT) {
            let Some(conn) = agent_conn(&ws).filter(|c| !c.closing) else {
                continue;
            };
            let deadline = logic::agent_deadline(conn.last_seen_ms, conn.report_interval_s)
                .max(conn.report_grace_until_ms.unwrap_or(0));
            if now > deadline {
                if let Err(error) = self.on_disconnect(&ws) {
                    console_error!("Hub stale disconnect failed: {}", error);
                }
                let _ = ws.close(Some(4000), Some("stale"));
            }
        }
        let next_due = self.evaluate_offline(now).unwrap_or_else(|error| {
            console_error!("Hub offline alerts failed: {}", error);
            Some(now + ALARM_PERIOD_MS)
        });
        if let Err(error) = self.dispatch_notifications() {
            console_error!("Hub notification dispatch failed: {}", error);
        }
        if let Err(error) = self.maintain(now) {
            console_error!("Hub maintenance failed: {}", error);
        }
        if let Err(error) = self.maintain_updates() {
            console_error!("Hub update maintenance failed: {}", error);
        }
        let has_agents = self.has_agents();
        let normal = if has_agents { ALARM_PERIOD_MS } else { 300_000 };
        let delay = next_due.map_or(normal, |due| (due - now).clamp(1000, normal));
        if !scheduled || had_agents != has_agents || delay < normal {
            self.state
                .storage()
                .set_alarm(Duration::from_millis(delay as u64))
                .await?;
        }
        Response::from_json(&"ok")
    }
}

impl Hub {
    async fn route(&self, req: Request) -> Result<Response> {
        let path = req.path();
        match (req.method(), path.as_str()) {
            (Method::Post, "/api/auth/login") => self.login(req).await,
            (Method::Post, "/api/auth/logout") => {
                let exp = req
                    .headers()
                    .get(H_ADMIN)?
                    .and_then(|s| s.parse::<i64>().ok())
                    .ok_or("Missing session")?;
                self.expire_dashboards(Some(exp));
                Response::empty().map(|res| res.with_status(204))
            }
            (Method::Get, "/ws/agent") => self.accept_agent(req).await,
            (Method::Get, "/ws/dashboard") => self.accept_dash(req.headers().get(H_ADMIN)?),
            (Method::Get, "/api/alerts/rules") => Response::from_json(&self.rules()?),
            (Method::Post, "/api/alerts/rules") => self.create_rule(req).await,
            (Method::Get, "/api/alerts/active") => Response::from_json(&self.active_alerts()?),
            (Method::Get, "/api/alerts/events") => self.alert_events(&req),
            (Method::Post, "/api/alerts/test") => self.test_notifications().await,
            (Method::Get, "/api/servers") => Response::from_json(&self.snapshot()?),
            (Method::Get, "/api/agent-updates") => Response::from_json(&self.agent_updates()?),
            (Method::Post, "/api/agent-updates") => self.request_updates(req).await,
            (Method::Post, "/api/servers") => self.create_server(req).await,
            (Method::Get, "/api/appearance") => Response::from_json(&self.appearance()?),
            (Method::Put, "/api/appearance") => self.set_appearance(req).await,
            _ => {
                if let Some(id) = path.strip_prefix("/api/alerts/rules/") {
                    return match req.method() {
                        Method::Patch => self.update_rule(id, req).await,
                        Method::Delete => self.delete_rule(id),
                        _ => error::not_found(),
                    };
                }
                let Some(rest) = path.strip_prefix("/api/servers/") else {
                    return error::not_found();
                };
                if let Some(id) = rest.strip_suffix("/token") {
                    if req.method() == Method::Post && auth::valid_id(id) {
                        return self.rotate_token(id);
                    }
                } else if let Some(id) = rest.strip_suffix("/history") {
                    if req.method() == Method::Get && auth::valid_id(id) {
                        return self.history(id, &req);
                    }
                } else if auth::valid_id(rest) {
                    match req.method() {
                        Method::Patch => return self.update_server(rest, req).await,
                        Method::Delete => return self.delete_server(rest),
                        _ => {}
                    }
                }
                error::not_found()
            }
        }
    }

    async fn login(&self, mut req: Request) -> Result<Response> {
        let secrets = auth::Secrets::load(&self.env).ok_or("Missing secrets")?;
        use futures_util::StreamExt;
        let Ok(mut stream) = req.stream() else {
            return error::bad_request("Expected a password");
        };
        let mut body = Vec::new();
        while let Some(chunk) = stream.next().await {
            let chunk = chunk?;
            if body.len().saturating_add(chunk.len()) > 4096 {
                return error::error(413, ApiErrorCode::BadRequest, "Login request exceeds 4 KiB");
            }
            body.extend_from_slice(&chunk);
        }
        let Ok(input) = serde_json::from_slice::<LoginRequest>(&body) else {
            return error::bad_request("Expected a password");
        };
        let ip = req
            .headers()
            .get("CF-Connecting-IP")?
            .unwrap_or_else(|| "local".into());
        let valid = auth::secret_eq(&input.password, &secrets.password);
        if self
            .login_failures
            .borrow_mut()
            .limited(&ip, now_ms(), !valid)
        {
            return error::error(
                429,
                ApiErrorCode::RateLimited,
                "Too many failed logins; retry in one minute",
            );
        }
        if !valid {
            return error::unauthorized();
        }
        auth::session_response(&req, &secrets.session_key, false)
    }

    async fn schedule_alarm(&self) -> Result<()> {
        let seconds = if self.has_agents() { 30 } else { 300 };
        self.state
            .storage()
            .set_alarm(Duration::from_secs(seconds))
            .await
    }

    async fn ensure_alarm_soon(&self) -> Result<()> {
        let storage = self.state.storage();
        if storage
            .get_alarm()
            .await?
            .is_none_or(|t| t > now_ms() + ALARM_PERIOD_MS)
        {
            storage
                .set_alarm(Duration::from_millis(ALARM_PERIOD_MS as u64))
                .await?;
        }
        Ok(())
    }

    async fn heal_alarm(&self, now: i64) {
        if self
            .alarm_check_ms
            .get()
            .is_some_and(|last| now.saturating_sub(last) < 300_000)
        {
            return;
        }
        // This throttle may be lost on eviction; correctness lives in the platform alarm.
        self.alarm_check_ms.set(Some(now));
        let result = async {
            if self.state.storage().get_alarm().await?.is_none() {
                self.schedule_alarm().await?;
            }
            Ok::<(), Error>(())
        }
        .await;
        if let Err(error) = result {
            console_error!("Hub alarm recovery failed: {}", error);
        }
    }
}
