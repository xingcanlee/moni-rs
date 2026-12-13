use std::collections::HashMap;

use moni_protocol::{
    AgentMessage, CLOSE_INCOMPATIBLE, HubMessage, PROTOCOL_VERSION, api::DashboardEvent,
};
use worker::*;

use super::{
    AgentConn, Attachment, CachedTraffic, Hub, TAG_AGENT, TAG_DASH, TAG_PUBLIC, agent_conn, save,
    schema, tag_for,
};
use crate::{
    auth::{self, H_COUNTRY, H_SERVER_ID, H_TOKEN_HASH, now_ms},
    error, logic, report_interval,
};

impl Hub {
    pub(super) async fn handle_message(
        &self,
        ws: WebSocket,
        message: WebSocketIncomingMessage,
    ) -> Result<()> {
        let Some(mut conn) = agent_conn(&ws).filter(|c| !c.closing) else {
            return Ok(());
        };
        let WebSocketIncomingMessage::String(text) = message else {
            return Ok(());
        };
        if text.len() > 16_384 {
            self.on_disconnect(&ws)?;
            ws.close(Some(1009), Some("message too large"))?;
            return Ok(());
        }
        let message = match serde_json::from_str::<AgentMessage>(&text) {
            Ok(message) => message,
            Err(error) => {
                let now = now_ms();
                if logic::warning_due(conn.parse_warn_ms, now) {
                    console_warn!(
                        "Invalid Agent message server={}: {}",
                        conn.server_id,
                        logic::safe_parse_error(&error)
                    );
                    conn.parse_warn_ms = Some(now);
                    save(&ws, conn)?;
                }
                return Ok(());
            }
        };
        if !conn.hello_received && !matches!(message, AgentMessage::Hello { .. }) {
            ws.close(Some(1008), Some("Hello required"))?;
            return Ok(());
        }
        if !matches!(message, AgentMessage::Metrics(_)) || self.rules_cache.borrow().is_none() {
            schema::ready(&self.state.storage().sql())?;
        }
        conn.last_seen_ms = now_ms();
        conn.report_grace_until_ms = None;
        self.heal_alarm(conn.last_seen_ms).await;
        if conn.hello_received {
            self.refresh_traffic(&ws, &mut conn)?;
        }
        let mut dispatch = false;
        match message {
            AgentMessage::Hello {
                protocol,
                agent_version,
                host,
                update_repo,
                country,
            } => {
                if conn.hello_received {
                    self.on_disconnect(&ws)?;
                    ws.close(Some(1008), Some("duplicate Hello"))?;
                    return Ok(());
                }
                if protocol != PROTOCOL_VERSION {
                    self.on_disconnect(&ws)?;
                    ws.close(Some(CLOSE_INCOMPATIBLE), Some("incompatible protocol"))?;
                    return Ok(());
                }
                // Bound untrusted metadata before storage; no host data is kept in attachments.
                if serde_json::to_string(&host)?.len() > 8192
                    || agent_version.len() > 128
                    || update_repo
                        .as_deref()
                        .is_some_and(|repo| !moni_protocol::release::valid_repo(repo))
                {
                    self.on_disconnect(&ws)?;
                    ws.close(Some(1009), Some("host metadata too large"))?;
                    return Ok(());
                }
                // A late alarm must not lose an entire outage when Hello arrives first.
                let server = self.server_row(&conn.server_id)?.ok_or("Unknown server")?;
                if server.last_seen_ms.is_some() {
                    self.offline_deadline(
                        &server,
                        &self.rules()?,
                        &self.active_alerts()?,
                        conn.last_seen_ms,
                    )?;
                }
                // The Agent sees its own interface address, which a proxy or tunnel hides from
                // Cloudflare, so its answer replaces the edge's guess made at connect time.
                let country = logic::country_code(country.as_deref()).or(conn.edge_country.take());
                self.state.storage().sql().exec(
                    "UPDATE servers SET last_seen_ms = ?, host_json = ?, agent_version = ?, country = COALESCE(?, country) WHERE id = ?",
                    vec![
                        conn.last_seen_ms.into(),
                        serde_json::to_string(&host)?.into(),
                        agent_version.as_str().into(),
                        country.into(),
                        conn.server_id.as_str().into(),
                    ],
                )?;
                for old in self
                    .state
                    .get_websockets_with_tag(&tag_for(&conn.server_id))
                {
                    if let Some(mut conn) =
                        agent_conn(&old).filter(|c| !c.closing && c.hello_received)
                    {
                        // Mark before close so the later callback cannot announce the replacement offline.
                        conn.closing = true;
                        save(&old, conn)?;
                        let _ = old.close(Some(4002), Some("replaced by new connection"));
                    }
                }
                self.offline_traffic.borrow_mut().remove(&conn.server_id);
                conn.traffic_month = self.safe_traffic_month(&conn.server_id);
                conn.hello_received = true;
                conn.update_repo = update_repo;
                conn.report_interval_s = self.desired_report_interval();
                ws.send(&HubMessage::Welcome {
                    server_id: conn.server_id.clone(),
                    report_interval_s: conn.report_interval_s,
                })?;
                self.confirm_update(&conn.server_id, &agent_version)?;
                self.deliver_update(&ws, &mut conn)?;
                save(&ws, conn.clone())?;
                self.resolve_server_alerts(&conn.server_id, true)?;
                dispatch = true;
                self.broadcast(&DashboardEvent::Online {
                    id: conn.server_id.clone(),
                    agent_version: Some(agent_version),
                    host: Some(host),
                });
                self.upsert_event(&conn.server_id)?;
            }
            AgentMessage::Metrics(frame) => {
                conn.latest = Some(frame.clone());
                dispatch = self.evaluate_metrics(&mut conn, &frame)?;
                save(&ws, conn.clone())?;
                self.broadcast(&DashboardEvent::Metrics {
                    id: conn.server_id,
                    frame,
                });
            }
            AgentMessage::Rollup(rollup) => {
                let stored = match self.store_rollup(&mut conn, &rollup).and_then(|stored| {
                    save(&ws, conn.clone())?;
                    Ok(stored)
                }) {
                    Ok(stored) => stored,
                    Err(error) => {
                        console_error!(
                            "Hub rollup persistence failed server={}: {}",
                            conn.server_id,
                            error
                        );
                        if let Err(error) = self.on_disconnect(&ws) {
                            console_error!("Hub disconnect after rollup failure failed: {}", error);
                        }
                        ws.close(Some(1011), Some("rollup persistence failed"))?;
                        return Err(error);
                    }
                };
                if stored {
                    self.broadcast(&DashboardEvent::Traffic {
                        id: conn.server_id,
                        traffic: conn.traffic_month.into(),
                    });
                }
                ws.send(&HubMessage::Ack {
                    minute_ms: rollup.minute_ms,
                })?;
            }
            AgentMessage::UpdateStatus {
                job_id,
                version,
                state,
                error,
            } => {
                self.receive_update_status(&conn, &job_id, &version, state, error)?;
                save(&ws, conn)?;
            }
        }
        if dispatch {
            self.dispatch_notifications()?;
        }
        Ok(())
    }

    pub(super) async fn accept_agent(&self, req: Request) -> Result<Response> {
        let Some(id) = req.headers().get(H_SERVER_ID)? else {
            return error::unauthorized();
        };
        let Some(hash) = req.headers().get(H_TOKEN_HASH)? else {
            return error::unauthorized();
        };
        let Some(row) = self.server_row(&id)? else {
            return error::unauthorized();
        };
        if !auth::secret_eq(&hash, &row.token_hash) {
            return error::unauthorized();
        }

        let tag = tag_for(&id);
        let pair = WebSocketPair::new()?;
        self.state
            .accept_websocket_with_tags(&pair.server, &[TAG_AGENT, &tag]);
        let now = now_ms();
        save(
            &pair.server,
            AgentConn {
                server_id: id.clone(),
                last_seen_ms: now,
                closing: false,
                latest: None,
                parse_warn_ms: None,
                pending: HashMap::new(),
                pending_warn_ms: None,
                traffic_month: CachedTraffic {
                    rx_bytes: 0.,
                    tx_bytes: 0.,
                    since_ms: 0,
                },
                report_interval_s: report_interval(&self.env),
                report_grace_until_ms: None,
                hello_received: false,
                edge_country: logic::country_code(req.headers().get(H_COUNTRY)?.as_deref()),
                update_repo: None,
                update_sent_job_id: None,
                update_sent_ms: None,
                update_attempts: 0,
            },
        )?;
        self.ensure_alarm_soon().await?;
        Response::from_websocket(pair.client)
    }

    pub(super) fn expire_dashboards(&self, logout: Option<i64>) {
        let now = now_ms();
        for ws in self.state.get_websockets_with_tag(TAG_DASH) {
            if let Ok(Some(Attachment::Dash {
                closing: false,
                expires_ms: Some(exp),
            })) = ws.deserialize_attachment()
                && (exp <= now || logout == Some(exp))
            {
                let _ = self.on_disconnect(&ws);
                let _ = ws.close(Some(4003), Some("session ended"));
            }
        }
    }

    pub(super) fn accept_dash(&self, audience: Option<String>) -> Result<Response> {
        let admin = audience.is_some();
        let expires_ms = audience.as_deref().and_then(|v| v.parse().ok());
        let servers = self.snapshot()?;
        let snapshot = if admin {
            DashboardEvent::Snapshot {
                servers,
                alerts: self.active_alerts()?,
            }
        } else {
            DashboardEvent::Snapshot {
                servers: servers.into_iter().map(logic::redact_server).collect(),
                alerts: Vec::new(),
            }
        };
        let pair = WebSocketPair::new()?;
        // The tag, not instance state, records the audience so it survives hibernation.
        let tag = if admin { TAG_DASH } else { TAG_PUBLIC };
        self.state.accept_websocket_with_tags(&pair.server, &[tag]);
        if let Err(error) = (|| {
            pair.server.serialize_attachment(Attachment::Dash {
                closing: false,
                expires_ms,
            })?;
            pair.server.send(&snapshot)
        })() {
            let _ = pair.server.serialize_attachment(Attachment::Dash {
                closing: true,
                expires_ms: None,
            });
            let _ = pair.server.close(Some(1011), Some("snapshot failed"));
            return Err(error);
        }
        self.sync_report_intervals();
        Response::from_websocket(pair.client)
    }

    pub(super) fn on_disconnect(&self, ws: &WebSocket) -> Result<()> {
        if matches!(
            ws.deserialize_attachment()?,
            Some(Attachment::Dash { closing: false, .. })
        ) {
            // Close callbacks can still see their socket in get_websockets_with_tag.
            ws.serialize_attachment(Attachment::Dash {
                closing: true,
                expires_ms: None,
            })?;
            self.sync_report_intervals();
            return Ok(());
        }
        let Some(mut conn) = agent_conn(ws).filter(|c| !c.closing) else {
            return Ok(());
        };
        conn.closing = true;
        let id = conn.server_id.clone();
        let last_seen_ms = conn.last_seen_ms;
        let online = conn.hello_received;
        save(ws, conn)?;
        if !online {
            return Ok(());
        }
        schema::ready(&self.state.storage().sql())?;
        if self
            .state
            .get_websockets_with_tag(&tag_for(&id))
            .iter()
            .any(|other| agent_conn(other).is_some_and(|c| !c.closing && c.hello_received))
        {
            return Ok(());
        }
        self.state.storage().sql().exec(
            "UPDATE servers SET last_seen_ms = ? WHERE id = ?",
            vec![last_seen_ms.into(), id.as_str().into()],
        )?;
        self.broadcast(&DashboardEvent::Offline { id, last_seen_ms });
        Ok(())
    }

    fn idle_report_interval(&self) -> u32 {
        crate::var_u32(&self.env, "REPORT_IDLE_INTERVAL_S", 30).max(report_interval(&self.env))
    }

    fn desired_report_interval(&self) -> u32 {
        let has_viewers = [TAG_DASH, TAG_PUBLIC].into_iter().any(|tag| {
            self.state.get_websockets_with_tag(tag).iter().any(|ws| {
                matches!(
                    ws.deserialize_attachment().ok().flatten(),
                    Some(Attachment::Dash { closing: false, .. })
                )
            })
        });
        if has_viewers {
            report_interval(&self.env)
        } else {
            self.idle_report_interval()
        }
    }

    fn update_report_interval(
        &self,
        ws: &WebSocket,
        conn: &mut AgentConn,
        interval: u32,
    ) -> Result<()> {
        let previous = conn.report_interval_s;
        if !conn.hello_received || previous == interval {
            return Ok(());
        }
        ws.send(&HubMessage::SetReportInterval {
            report_interval_s: interval,
        })?;
        // A faster period must allow a fresh sample; viewer churn must not keep a dead agent alive.
        let grace = logic::agent_deadline(conn.last_seen_ms, previous)
            .max(logic::agent_deadline(now_ms(), interval))
            .max(conn.report_grace_until_ms.unwrap_or(0))
            .min(logic::agent_deadline(
                conn.last_seen_ms,
                self.idle_report_interval(),
            ));
        conn.report_interval_s = interval;
        conn.report_grace_until_ms = Some(grace);
        Ok(())
    }

    fn sync_report_intervals(&self) {
        let interval = self.desired_report_interval();
        for ws in self.state.get_websockets_with_tag(TAG_AGENT) {
            let Some(mut conn) = agent_conn(&ws).filter(|c| !c.closing) else {
                continue;
            };
            if !conn.hello_received || conn.report_interval_s == interval {
                continue;
            }
            if let Err(error) = self
                .update_report_interval(&ws, &mut conn, interval)
                .and_then(|()| save(&ws, conn))
            {
                console_error!("Hub report interval update failed: {}", error);
                let _ = self.on_disconnect(&ws);
                let _ = ws.close(Some(1011), Some("report interval update failed"));
            }
        }
    }

    pub(super) fn broadcast(&self, event: &DashboardEvent) {
        let Ok(json) = serde_json::to_string(event) else {
            return;
        };
        let now = now_ms();
        for ws in self.state.get_websockets_with_tag(TAG_DASH) {
            if let Ok(Some(Attachment::Dash {
                closing: false,
                expires_ms,
            })) = ws.deserialize_attachment()
                && expires_ms.is_none_or(|t| t > now)
            {
                let _ = ws.send_with_str(&json);
            }
        }
        let public = self.state.get_websockets_with_tag(TAG_PUBLIC);
        if public.is_empty() {
            return;
        }
        let redacted = match logic::public_view(event) {
            logic::PublicView::Same => json,
            logic::PublicView::Redacted(event) => match serde_json::to_string(&event) {
                Ok(json) => json,
                Err(_) => return,
            },
            logic::PublicView::Hidden => return,
        };
        for ws in public {
            let _ = ws.send_with_str(&redacted);
        }
    }
}
