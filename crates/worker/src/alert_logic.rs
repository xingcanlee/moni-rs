//! Alert decisions are independent of storage and the Worker runtime.
use moni_protocol::api::{AlertMetric, AlertOp, AlertRule, MetricsFrame};

#[derive(Debug, PartialEq, Eq)]
pub enum Action {
    Ok,
    Pending(i64),
    Firing,
    KeepFiring,
    Resolved,
}

fn percentage(metric: AlertMetric) -> bool {
    matches!(
        metric,
        AlertMetric::Cpu | AlertMetric::Mem | AlertMetric::Swap | AlertMetric::Disk
    )
}

pub fn valid_thresholds(rule: &AlertRule) -> bool {
    if rule.metric == AlertMetric::Offline {
        return true;
    }
    let valid = |v: f64| v.is_finite() && v >= 0.0 && (!percentage(rule.metric) || v <= 100.0);
    valid(rule.threshold)
        && rule.recover_threshold.is_none_or(|r| {
            valid(r)
                && match rule.op {
                    AlertOp::Gt => r <= rule.threshold,
                    AlertOp::Lt => r >= rule.threshold,
                }
        })
}

pub fn evaluate(
    rule: &AlertRule,
    value: f64,
    pending_since: Option<i64>,
    firing: bool,
    now_ms: i64,
) -> Action {
    if !rule.enabled || !valid_thresholds(rule) {
        return if firing { Action::Resolved } else { Action::Ok };
    }
    if !value.is_finite() {
        return if firing {
            Action::KeepFiring
        } else {
            Action::Ok
        };
    }
    if firing {
        let recover = rule.recover_threshold.unwrap_or(match rule.op {
            AlertOp::Gt => rule.threshold * 0.9,
            AlertOp::Lt => rule.threshold * 1.1,
        });
        let recovered = match rule.op {
            // At a physical boundary there is no strictly lower/higher reading to wait for.
            AlertOp::Gt => value < recover || value == 0.0,
            AlertOp::Lt => value > recover || (percentage(rule.metric) && value == 100.0),
        };
        return if recovered {
            Action::Resolved
        } else {
            Action::KeepFiring
        };
    }
    let breached = match rule.op {
        AlertOp::Gt => value > rule.threshold,
        AlertOp::Lt => value < rule.threshold,
    };
    if !breached {
        return Action::Ok;
    }
    let since = pending_since.unwrap_or(now_ms);
    if now_ms.saturating_sub(since) >= i64::from(rule.duration_s) * 1000 {
        Action::Firing
    } else {
        Action::Pending(since)
    }
}

pub fn metric_value(metric: AlertMetric, frame: &MetricsFrame) -> f64 {
    match metric {
        AlertMetric::Cpu => f64::from(frame.cpu_pct),
        AlertMetric::Mem => crate::logic::percentage(frame.mem_used, frame.mem_total),
        AlertMetric::Swap => crate::logic::percentage(frame.swap_used, frame.swap_total),
        AlertMetric::Disk => crate::logic::percentage(frame.disk_used, frame.disk_total),
        AlertMetric::Load1 => f64::from(frame.load1),
        AlertMetric::NetRx => frame.net_rx_bps as f64,
        AlertMetric::NetTx => frame.net_tx_bps as f64,
        AlertMetric::Offline => 0.0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn rule() -> AlertRule {
        AlertRule {
            id: "cpu".into(),
            name: "CPU".into(),
            server_id: None,
            metric: AlertMetric::Cpu,
            op: AlertOp::Gt,
            threshold: 90.0,
            recover_threshold: None,
            duration_s: 5,
            enabled: true,
            created_ms: 0,
        }
    }

    #[test]
    fn duration_requires_continuous_breach_and_uses_inclusive_deadline() {
        let r = rule();
        assert_eq!(evaluate(&r, 91.0, None, false, 1000), Action::Pending(1000));
        assert_eq!(
            evaluate(&r, 91.0, Some(1000), false, 5999),
            Action::Pending(1000)
        );
        assert_eq!(evaluate(&r, 91.0, Some(1000), false, 6000), Action::Firing);
        assert_eq!(evaluate(&r, 90.0, Some(1000), false, 6000), Action::Ok);
        assert_eq!(evaluate(&r, 91.0, None, false, 7000), Action::Pending(7000));
    }

    #[test]
    fn reject_overlapping_or_out_of_range_conditions() {
        let mut r = rule();
        for threshold in [-1.0, 101.0, f64::NAN] {
            r.threshold = threshold;
            assert!(!valid_thresholds(&r));
        }
        r.threshold = 15.0;
        r.recover_threshold = Some(25.0);
        assert!(!valid_thresholds(&r));
        assert_eq!(evaluate(&r, 20.0, None, false, 100), Action::Ok);
        r.op = AlertOp::Lt;
        assert!(valid_thresholds(&r));
        r.recover_threshold = Some(10.0);
        assert!(!valid_thresholds(&r));
    }

    #[test]
    fn recovery_at_physical_limits() {
        let mut r = rule();
        r.threshold = 0.0;
        assert_eq!(evaluate(&r, 0.0, None, true, 0), Action::Resolved);
        r.op = AlertOp::Lt;
        r.threshold = 95.0;
        assert_eq!(evaluate(&r, 100.0, None, true, 0), Action::Resolved);
        r.metric = AlertMetric::Load1;
        assert_eq!(evaluate(&r, 100.0, None, true, 0), Action::KeepFiring);
    }

    #[test]
    fn hysteresis_keeps_firing_until_recovery_threshold_is_crossed() {
        let mut r = rule();
        for value in [95.0, 89.0, 81.0] {
            assert_eq!(evaluate(&r, value, None, true, 0), Action::KeepFiring);
        }
        assert_eq!(evaluate(&r, 80.0, None, true, 0), Action::Resolved);
        r.recover_threshold = Some(85.0);
        assert_eq!(evaluate(&r, 84.0, None, true, 0), Action::Resolved);
    }

    #[test]
    fn lt_duration_zero_disabled_and_invalid_values() {
        let mut r = rule();
        r.op = AlertOp::Lt;
        r.duration_s = 0;
        assert_eq!(evaluate(&r, 89.0, None, false, 0), Action::Firing);
        assert_eq!(evaluate(&r, 90.0, None, false, 0), Action::Ok);
        assert_eq!(evaluate(&r, 98.0, None, true, 0), Action::KeepFiring);
        assert_eq!(evaluate(&r, 100.0, None, true, 0), Action::Resolved);
        r.enabled = false;
        assert_eq!(evaluate(&r, 89.0, Some(0), false, 5000), Action::Ok);
        assert_eq!(evaluate(&r, 89.0, None, true, 0), Action::Resolved);
        r.enabled = true;
        assert_eq!(evaluate(&r, f64::NAN, None, false, 0), Action::Ok);
        assert_eq!(
            evaluate(&r, f64::INFINITY, None, true, 0),
            Action::KeepFiring
        );
    }
}
