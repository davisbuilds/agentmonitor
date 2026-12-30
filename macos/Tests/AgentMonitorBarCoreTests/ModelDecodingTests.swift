import AgentMonitorBarCore
import Foundation
import Testing

@Suite("Model Decoding")
struct ModelDecodingTests {
    @Test("Decodes /api/health with build, startup, pricing, and harness drift")
    func decodesHealthResponse() throws {
        let json = """
        {
          "status": "ok",
          "version": "0.6.0",
          "uptime": 4215,
          "db_size_bytes": 1048576,
          "sse_clients": 2,
          "build": {
            "tracked": true,
            "stale": true,
            "started": "abc123",
            "current": "def456"
          },
          "startup": {
            "ready": true,
            "watcher_synced": true,
            "trace_backfill_pending": false,
            "error": null
          },
          "pricing": {
            "unpriced_models": [
              {
                "model": "claude-future-9",
                "usage_events": 14,
                "last_seen": "2026-12-28T16:00:00.000Z"
              }
            ]
          },
          "harness_drift": {
            "collected": true,
            "total": 1,
            "findings": [
              {
                "signal": "unknown_record_kind",
                "harness": "codex",
                "first_seen_version": "0.180.0",
                "first_seen_at": "2026-12-28T10:00:00Z",
                "record_kind": "event_msg/raw_response_completed"
              }
            ]
          }
        }
        """

        let decoded = try AgentMonitorJSON.makeDecoder().decode(
            HealthResponse.self,
            from: Data(json.utf8)
        )

        #expect(decoded.status == "ok")
        #expect(decoded.version == "0.6.0")
        #expect(decoded.uptime == 4215)
        #expect(decoded.dbSizeBytes == 1_048_576)
        #expect(decoded.sseClients == 2)
        #expect(decoded.build?.tracked == true)
        #expect(decoded.build?.stale == true)
        #expect(decoded.startup?.ready == true)
        #expect(decoded.pricing?.unpricedModels.count == 1)
        #expect(decoded.pricing?.unpricedModels.first?.model == "claude-future-9")
        #expect(decoded.harnessDrift?.total == 1)
        #expect(decoded.harnessDrift?.findings.first?.recordKind == "event_msg/raw_response_completed")
    }

    @Test("Decodes /api/provider-quotas across Claude, Codex, Antigravity pools, and unknown future providers")
    func decodesProviderQuotas() throws {
        let json = """
        [
          {
            "provider": "claude",
            "agent_type": "claude_code",
            "status": "available",
            "source": "claude-oauth-usage",
            "updated_at": "2026-12-28T16:15:00Z",
            "account_label": "user@example.com",
            "plan_type": "max_5x",
            "limit_id": null,
            "limit_name": null,
            "error_message": null,
            "primary": {
              "used_percent": 32.5,
              "remaining_percent": 67.5,
              "resets_at": "2026-12-28T19:00:00Z",
              "window_minutes": 300
            },
            "secondary": {
              "used_percent": 64.0,
              "remaining_percent": 36.0,
              "resets_at": "2027-01-02T00:00:00Z",
              "window_minutes": 10080
            },
            "credits": null,
            "stale": false,
            "windows_observed_at": "2026-12-28T16:15:00Z"
          },
          {
            "provider": "antigravity",
            "agent_type": "antigravity",
            "status": "available",
            "source": "antigravity-cli-usage",
            "updated_at": "2026-12-28T16:14:00Z",
            "account_label": null,
            "plan_type": "pro",
            "limit_id": null,
            "limit_name": null,
            "error_message": null,
            "buckets": [
              {
                "id": "gemini-5h",
                "label": "Gemini 5h",
                "used_percent": 15.0,
                "remaining_percent": 85.0,
                "remaining_amount": null,
                "resets_at": "2026-12-28T20:00:00Z",
                "window_minutes": 300,
                "disabled": false,
                "observed_at": "2026-12-28T16:14:00Z"
              },
              {
                "id": "3p-weekly",
                "label": "Claude / GPT 1w",
                "used_percent": 90.0,
                "remaining_percent": 10.0,
                "remaining_amount": null,
                "resets_at": "2027-01-01T00:00:00Z",
                "window_minutes": 10080,
                "disabled": false,
                "observed_at": "2026-12-28T16:14:00Z"
              },
              {
                "id": "legacy-disabled",
                "label": "Disabled Pool",
                "used_percent": 100.0,
                "remaining_percent": 0.0,
                "remaining_amount": null,
                "resets_at": null,
                "window_minutes": 300,
                "disabled": true,
                "observed_at": "2026-12-28T16:14:00Z"
              }
            ],
            "primary": null,
            "secondary": null,
            "credits": null,
            "stale": false,
            "windows_observed_at": "2026-12-28T16:14:00Z"
          },
          {
            "provider": "cursor",
            "agent_type": "cursor",
            "status": "degraded",
            "source": "cursor-cli",
            "updated_at": null,
            "account_label": null,
            "plan_type": null,
            "limit_id": null,
            "limit_name": null,
            "error_message": "rate limited",
            "primary": null,
            "secondary": null,
            "credits": null
          }
        ]
        """

        let decoded = try AgentMonitorJSON.makeDecoder().decode(
            [ProviderQuotaSnapshot].self,
            from: Data(json.utf8)
        )

        #expect(decoded.count == 3)
        #expect(decoded[0].provider == .claude)
        #expect(decoded[0].status == .available)
        #expect(decoded[0].planType == "max_5x")
        #expect(decoded[0].primary?.remainingPercent == 67.5)
        #expect(decoded[1].provider == .antigravity)
        #expect(decoded[1].buckets?.count == 3)
        #expect(decoded[1].buckets?[2].disabled == true)
        #expect(decoded[2].provider == .unknown("cursor"))
        #expect(decoded[2].status == .unknown("degraded"))
    }

    @Test("Decodes /api/v2/monitor/sessions with projection fields and unknown enum fallback")
    func decodesMonitorSessions() throws {
        let json = """
        {
          "sessions": [
            {
              "id": "sess-1",
              "agent_id": "claude-1",
              "agent_type": "claude_code",
              "project": "agentmonitor",
              "branch": "feat/macos-menubar",
              "status": "active",
              "started_at": "2026-12-28 15:00:00",
              "last_event_at": "2026-12-28 16:18:00",
              "mode": "interactive",
              "metadata": { "nested": true },
              "event_count": 42,
              "tokens_in": 12000,
              "tokens_out": 3400,
              "total_cost_usd": 1.85,
              "files_edited": 3,
              "lines_added": 120,
              "lines_removed": 15,
              "title": "Build macOS menu bar core",
              "first_message": "Let's build phase 1",
              "context_used_tokens": 95000,
              "context_window_tokens": 200000,
              "context_pct": 47.5,
              "integration_mode": "claude-jsonl",
              "fidelity": "full",
              "parent_session_id": null
            },
            {
              "id": "sess-2",
              "agent_id": "codex-1",
              "agent_type": "codex",
              "status": "paused",
              "started_at": "2026-12-28T15:30:00Z",
              "last_event_at": "2026-12-28T16:10:00Z",
              "mode": "scheduled",
              "metadata": "{\\"raw\\":1}",
              "parent_session_id": "sess-1"
            }
          ],
          "total": 2
        }
        """

        let decoded = try AgentMonitorJSON.makeDecoder().decode(
            MonitorSessionsResponse.self,
            from: Data(json.utf8)
        )

        #expect(decoded.total == 2)
        #expect(decoded.sessions.count == 2)
        #expect(decoded.sessions[0].status == .active)
        #expect(decoded.sessions[0].mode == .interactive)
        #expect(decoded.sessions[0].contextPct == 47.5)
        #expect(decoded.sessions[0].title == "Build macOS menu bar core")
        #expect(decoded.sessions[1].status == .unknown("paused"))
        #expect(decoded.sessions[1].mode == .unknown("scheduled"))
        #expect(decoded.sessions[1].parentSessionId == "sess-1")
    }

    @Test("Decodes /api/v2/usage/summary and sums all four token buckets")
    func decodesUsageSummary() throws {
        let json = """
        {
          "total_cost_usd": 42.75,
          "total_input_tokens": 100000,
          "total_output_tokens": 25000,
          "total_cache_read_tokens": 800000,
          "total_cache_write_tokens": 75000,
          "total_usage_events": 310,
          "total_sessions": 12,
          "active_days": 5,
          "span_days": 7,
          "cache_hit_rate": 0.82,
          "prior_total_cost_usd": 38.10,
          "cost_delta_pct": 12.2
        }
        """

        let decoded = try AgentMonitorJSON.makeDecoder().decode(
            UsageSummaryResponse.self,
            from: Data(json.utf8)
        )

        #expect(decoded.totalCostUsd == 42.75)
        #expect(decoded.totalSessions == 12)
        #expect(decoded.totalTokens == 1_000_000)
    }

    @Test("StatsBroadcastSnapshot resolves quota_monitor with usage_monitor fallback")
    func resolvesBroadcastQuotas() throws {
        let json = """
        {
          "total_events": 10,
          "active_sessions": 1,
          "live_sessions": 1,
          "total_sessions": 3,
          "active_agents": 1,
          "total_tokens_in": 100,
          "total_tokens_out": 50,
          "total_cost_usd": 0.25,
          "usage_monitor": [
            {
              "provider": "codex",
              "agent_type": "codex",
              "status": "available",
              "primary": {
                "used_percent": 12,
                "remaining_percent": 88,
                "resets_at": null,
                "window_minutes": 300
              }
            }
          ]
        }
        """

        let decoded = try AgentMonitorJSON.makeDecoder().decode(
            StatsBroadcastSnapshot.self,
            from: Data(json.utf8)
        )

        #expect(decoded.resolvedQuotas.count == 1)
        #expect(decoded.resolvedQuotas.first?.provider == .codex)
    }
}
