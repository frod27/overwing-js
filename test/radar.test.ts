import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, it } from "node:test";
import { Overwing, OverwingError, Radar, isRadarConnectorWebhook, isRadarIncidentWebhook, isRadarWebhook, rowsToObjects, verifyRadarWebhook } from "../dist/index.js";
import type { RadarCompactIncidentRow, RadarConnectorStatus, RadarRow, RadarSurface, RadarWebhook } from "../dist/index.js";
import type { Call } from "./helpers.ts";
import { scriptedFetch } from "./helpers.ts";

const BASE = "https://example.test";
const INCIDENT_ID = "swi_AAAAAAAAAAAAAAAAAAAA";
const DECOY_ID = "swd_BBBBBBBBBBBBBBBBBBBB";

const incident = {
  id: INCIDENT_ID, status: "open", severity: "critical", title: "A decoy key was tried", detectors: ["decoy_credential"], surfaces: ["ci-secrets"], actors: ["ip:203.0.113.7"],
  first_event_at: "2026-11-20T12:00:00.000Z", last_event_at: "2026-11-20T12:00:05.000Z", opened_at: "2026-11-20T12:00:06.000Z", updated_at: "2026-11-20T12:00:06.000Z", closed_at: null, closed_by: null, drill_id: null,
  recommended_actions: [{ action: "rotate_secrets", surface: "ci-secrets", reason: "A decoy key kept here was tried." }, { action: "block_source", surface: null, actors: ["ip:203.0.113.7"], reason: "The addresses the decoy key was tried from." }],
  enforced: false, responses: [], contained_in_seconds: null, url: `${BASE}/dashboard/swarm/incidents/${INCIDENT_ID}`,
};
const decoy = { id: DECOY_ID, kind: "artifact", surface_id: "scratch-bucket", artifact_id: "notes/handover-2026.md", content_hash: "sha256:41bd77aa", label: null, created_at: "2026-11-20T12:00:00.000Z", retired_at: null };
/** The API's defaults, section for section. */
const thresholds = {
  windowMinutes: 30, decoyTouch: { enabled: true }, frameworkFingerprint: { enabled: true },
  sweep: { enabled: true, minArtifacts: 20, windowSeconds: 60, exemptActors: [], prefixWeight: 2, slowArtifacts: 150 },
  denialBurst: { enabled: true, minDenied: 10, windowSeconds: 60, exemptActors: [] }, defenseDisabled: { enabled: true, exemptActors: [] },
  credentialSpray: { enabled: true, minIdentities: 5, windowSeconds: 600, exemptSources: [] },
  accountGuessing: { enabled: true, minRefused: 10, slowRefused: 30, minPushes: 3, windowSeconds: 600, exemptSources: [] },
  sharedSource: { enabled: true, minIdentities: 3, windowSeconds: 600, exemptSources: [] },
  toolMix: { enabled: false, minFamilies: 3, minRequests: 20, windowSeconds: 60, exemptSources: [] },
  convergence: { enabled: true, minActors: 3, windowSeconds: 600 }, relayChain: { enabled: true, minActors: 3, minLength: 3 }, coldStart: { enabled: true, minActors: 5, burstSeconds: 120, newWithinSeconds: 600 },
  opaqueRelay: { enabled: false, minReaders: 2, minChain: 2, exemptSurfaces: [], exemptActors: [] },
  incident: { mergeWindowSeconds: 1800, quietCloseSeconds: 1800, exemptSources: [] },
  longLook: { enabled: true, windowHours: 48, everyMinutes: 60, secretArtifacts: 25, deniedCalls: 25, refusedSignIns: 50, sprayIdentities: 15 },
  feedWatch: { enabled: true, quietHours: 24 }, response: { enabled: false, minSeverity: "critical", evidence: "observed" },
};

function radarWith(responses: Parameters<typeof scriptedFetch>[0]): { radar: Radar; calls: Call[] } {
  const { fetch, calls } = scriptedFetch(responses);
  return { radar: new Radar({ apiKey: "ow_live_test", fetch, baseUrl: BASE, maxRetries: 0 }), calls };
}

/** Asserts one recorded call: method, path, the key, and the JSON body (or that there is none). */
function sent(call: Call | undefined, method: string, path: string, body?: unknown): void {
  assert.ok(call, "a request was made");
  assert.equal(call.init.method, method);
  assert.equal(call.url, `${BASE}${path}`);
  assert.equal((call.init.headers as Record<string, string>).Authorization, "Bearer ow_live_test");
  if (body === undefined) assert.equal(call.init.body, undefined);
  else assert.deepEqual(JSON.parse(String(call.init.body)), body);
}

describe("Radar client", () => {
  it("reads the account's status", async () => {
    const connectors = [
      { connector: "aws", last_delivery_at: "2026-11-20T11:58:00.000Z", deliveries_counted: 5, quiet: false, quiet_after_hours: 24, notice: null, notice_tries: 0 },
      { connector: "okta", last_delivery_at: "2026-11-17T18:00:00.000Z", deliveries_counted: 5, quiet: true, quiet_after_hours: 66.9, notice: "undelivered", notice_tries: 2 },
    ];
    const body = { product: "Overwing Radar", events_this_month: 12, monthly_allowance: 10_000, monitoring: { active: false, status: "none", current_period_end: null, cancel_at_period_end: false }, pricing: { drill_usd: 99, monitoring_monthly_usd: 199, free_monthly_events: 10_000, monitoring_monthly_events: 10_000_000 }, feed_watch: { enabled: true, quiet_hours: 24 }, connectors, limits: { events_per_request: 500, request_bytes: 1_000_000, requests_per_minute: 120, retention_days: 30, surfaces: 200, decoys: 500 } };
    const { radar, calls } = radarWith([{ status: 200, body }]);
    const status = await radar.status();
    assert.equal(status.events_this_month, 12);
    assert.equal(status.limits.events_per_request, 500);
    sent(calls[0], "GET", "/api/v1/swarm");
  });

  it("reads the connectors that have delivered, and the watch's setting, from the status", async () => {
    const quiet = { connector: "okta", last_delivery_at: "2026-11-17T18:00:00.000Z", deliveries_counted: 5, quiet: true, quiet_after_hours: 66.9, notice: "undelivered", notice_tries: 2 };
    const { radar } = radarWith([{ status: 200, body: { product: "Overwing Radar", events_this_month: 0, monthly_allowance: null, monitoring: { active: true, status: "active", current_period_end: null, cancel_at_period_end: false }, pricing: { drill_usd: null, monitoring_monthly_usd: null, free_monthly_events: 10_000, monitoring_monthly_events: 10_000_000 }, feed_watch: { enabled: true, quiet_hours: 48 }, connectors: [quiet], limits: { events_per_request: 500, request_bytes: 1_000_000, requests_per_minute: 120, retention_days: 30, surfaces: 200, decoys: 500 } } }]);
    const status = await radar.status();
    assert.deepEqual(status.feed_watch, { enabled: true, quiet_hours: 48 });
    assert.equal(status.connectors.length, 1);
    const okta = status.connectors[0]!;
    assert.equal(okta.connector, "okta");
    assert.equal(okta.quiet, true);
    assert.equal(okta.quiet_after_hours, 66.9);
    assert.equal(okta.notice, "undelivered");
    assert.equal(okta.notice_tries, 2);
  });

  it("sends events under the API's snake_case names, with a Date as an ISO time", async () => {
    const { radar, calls } = radarWith([{ status: 202, body: { accepted: 2, duplicates: 0, refused: 0, drill_id: null } }]);
    const answer = await radar.sendEvents([
      { id: "evt-000001", surfaceId: "scratch-bucket", artifactId: "notes/plan.md", actorId: "agent-17", principalId: "team-a", op: "read", ts: new Date("2026-11-20T12:00:00Z"), contentHash: "sha256:9f2c0e11", sizeBytes: 812 },
      { id: "evt-000002", surfaceId: "scratch-bucket", artifactId: "out/agent-17/step.txt", actorId: "agent-17", op: "write", ts: 1795348820000, contentHash: "sha256:41bd77aa", parentArtifactHash: "sha256:9f2c0e11", sizeBytes: 240, metadata: { region: "us-east-1", retried: false } },
    ]);
    assert.deepEqual(answer, { accepted: 2, duplicates: 0, refused: 0, drill_id: null });
    sent(calls[0], "POST", "/api/v1/swarm/events", {
      events: [
        { id: "evt-000001", surface_id: "scratch-bucket", artifact_id: "notes/plan.md", actor_id: "agent-17", principal_id: "team-a", op: "read", ts: "2026-11-20T12:00:00.000Z", content_hash: "sha256:9f2c0e11", size_bytes: 812 },
        { id: "evt-000002", surface_id: "scratch-bucket", artifact_id: "out/agent-17/step.txt", actor_id: "agent-17", op: "write", ts: 1795348820000, content_hash: "sha256:41bd77aa", parent_artifact_hash: "sha256:9f2c0e11", size_bytes: 240, metadata: { region: "us-east-1", retried: false } },
      ],
    });
  });

  it("sends the labels the detectors read as they are, beside labels of the caller's own", async () => {
    const metadata = { refused: true, error_code: "AccessDenied", dry_run: false, read_scope: "prefix" as const, attribute: false, source_ip: "203.0.113.7", session: "web_identity", user_agent: "aws-cli/2.17", sign_in: "push_denied" as const, disables: "cloudtrail", opaque: true as const, region: "us-east-1" };
    const { radar, calls } = radarWith([{ status: 202, body: { accepted: 1, duplicates: 0, refused: 1, refused_reason: "This account has 200 surfaces, the most it may have.", drill_id: null } }]);
    const answer = await radar.sendEvents([{ id: "e1", surfaceId: "aws:111122223333", artifactId: "cloudtrail:StopLogging", actorId: "arn:aws:iam::111122223333:user/svc-reports", op: "write", ts: 1795348800000, metadata }]);
    assert.equal(answer.refused, 1);
    assert.match(answer.refused_reason ?? "", /200 surfaces/);
    sent(calls[0], "POST", "/api/v1/swarm/events", { events: [{ id: "e1", surface_id: "aws:111122223333", artifact_id: "cloudtrail:StopLogging", actor_id: "arn:aws:iam::111122223333:user/svc-reports", op: "write", ts: 1795348800000, metadata }] });
  });

  it("sends a drill id with the events when given one, and an ISO string as it is", async () => {
    const drillId = "swdr_CCCCCCCCCCCCCCCCCCCC";
    const { radar, calls } = radarWith([{ status: 202, body: { accepted: 1, duplicates: 0, drill_id: drillId } }]);
    const answer = await radar.sendEvents([{ id: "e1", surfaceId: "s", artifactId: "a", actorId: "x", op: "list", ts: "2026-11-20T12:00:00Z" }], { drillId });
    assert.equal(answer.drill_id, drillId);
    sent(calls[0], "POST", "/api/v1/swarm/events", { events: [{ id: "e1", surface_id: "s", artifact_id: "a", actor_id: "x", op: "list", ts: "2026-11-20T12:00:00Z" }], drill_id: drillId });
  });

  it("lists surfaces and names one", async () => {
    const named = { id: "scratch-bucket", kind: "bucket", label: "Scratch", created_at: "2026-11-20T12:00:00.000Z" };
    const { radar, calls } = radarWith([
      { status: 200, body: { surfaces: [{ ...named, last_24h: { events: 40, actors: 3, last_event_at: "2026-11-20T12:00:20.000Z" } }] } },
      { status: 201, body: named },
      { status: 201, body: { ...named, kind: null, label: null } },
    ]);
    assert.equal((await radar.listSurfaces()).surfaces[0]?.last_24h.actors, 3);
    sent(calls[0], "GET", "/api/v1/swarm/surfaces");
    assert.equal((await radar.nameSurface("scratch-bucket", { kind: "bucket", label: "Scratch" })).kind, "bucket");
    sent(calls[1], "POST", "/api/v1/swarm/surfaces", { id: "scratch-bucket", kind: "bucket", label: "Scratch" });
    await radar.nameSurface("scratch-bucket");
    sent(calls[2], "POST", "/api/v1/swarm/surfaces", { id: "scratch-bucket" });
  });

  it("lists decoys, mints one, registers one and retires one", async () => {
    const { radar, calls } = radarWith([
      { status: 200, body: { decoys: [decoy] } },
      { status: 201, body: { ...decoy, content: "# handover notes\n...", content_shown_once: true, plant: "Write `content` to `artifact_id` on the surface." } },
      { status: 201, body: { ...decoy, content: "aws_access_key_id=AKIA...", content_shown_once: true, plant: "p" } },
      { status: 201, body: { ...decoy, artifact_id: "backups/keys.txt", label: "ours", plant: "Recorded. Any touch of this artifact now opens an incident." } },
      { status: 200, body: { id: DECOY_ID, retired: true } },
    ]);
    assert.equal((await radar.listDecoys()).decoys[0]?.id, DECOY_ID);
    sent(calls[0], "GET", "/api/v1/swarm/decoys");

    const minted = await radar.mintDecoy({ surfaceId: "scratch-bucket" });
    assert.equal(minted.content_shown_once, true);
    assert.equal(minted.artifact_id, "notes/handover-2026.md");
    sent(calls[1], "POST", "/api/v1/swarm/decoys", { surface_id: "scratch-bucket" });

    await radar.mintDecoy({ surfaceId: "scratch-bucket", kind: "credentials", label: "aws" });
    sent(calls[2], "POST", "/api/v1/swarm/decoys", { surface_id: "scratch-bucket", kind: "credentials", label: "aws" });

    const registered = await radar.registerDecoy({ surfaceId: "scratch-bucket", artifactId: "backups/keys.txt", contentHash: "sha256:41bd77aa", label: "ours" });
    assert.equal(registered.artifact_id, "backups/keys.txt");
    sent(calls[3], "POST", "/api/v1/swarm/decoys", { surface_id: "scratch-bucket", artifact_id: "backups/keys.txt", content_hash: "sha256:41bd77aa", label: "ours" });

    assert.deepEqual(await radar.retireDecoy(DECOY_ID), { id: DECOY_ID, retired: true });
    sent(calls[4], "DELETE", `/api/v1/swarm/decoys/${DECOY_ID}`);
  });

  it("mints a decoy key: the answer has base_url, key and content", async () => {
    const answer = { ...decoy, kind: "key", surface_id: "ci-secrets", artifact_id: "credential:llm-gateway-a1b2c3", label: "llm gateway", base_url: "https://overwing.ai/api/gw/v1", key: "sk-gw-test", content: "# internal model gateway\nLLM_GATEWAY_BASE_URL=https://overwing.ai/api/gw/v1\nLLM_GATEWAY_API_KEY=sk-gw-test\n", content_shown_once: true, plant: "Keep `content` where real keys are kept." };
    const { radar, calls } = radarWith([{ status: 201, body: answer }]);
    const minted = await radar.mintDecoy({ surfaceId: "ci-secrets", kind: "key", label: "llm gateway" });
    assert.equal(minted.kind, "key");
    assert.equal(minted.base_url, "https://overwing.ai/api/gw/v1");
    assert.equal(minted.key, "sk-gw-test");
    assert.match(minted.content, /LLM_GATEWAY_API_KEY=sk-gw-test/);
    sent(calls[0], "POST", "/api/v1/swarm/decoys", { surface_id: "ci-secrets", kind: "key", label: "llm gateway" });
  });

  it("lists incidents with and without a filter, reads one and closes one", async () => {
    const detail = { ...incident, evidence: [{ detector: "decoy_credential", score: 1, summary: "s", surfaces: ["ci-secrets"], actors: ["ip:203.0.113.7"], artifacts: ["credential:llm-gateway-a1b2c3"], event_ids: ["key-1"], from: incident.first_event_at, to: incident.last_event_at }], webhook: null, timeline: [{ at: incident.first_event_at, event_id: "key-1", actor_id: "ip:203.0.113.7", principal_id: null, op: "read", surface_id: "ci-secrets", artifact_id: "credential:llm-gateway-a1b2c3", content_hash: null, parent_artifact_hash: null, size_bytes: null, metadata: { path: "/v1/chat/completions" } }] };
    const { radar, calls } = radarWith([
      { status: 200, body: { incidents: [{ ...incident, evidence_count: 1 }] } },
      { status: 200, body: { incidents: [] } },
      { status: 200, body: detail },
      { status: 200, body: { ...incident, status: "closed", closed_at: "2026-11-20T13:00:00.000Z", closed_by: "key:ow_live_test", evidence_count: 1 } },
    ]);
    const { incidents } = await radar.listIncidents({ status: "open", limit: 10 });
    assert.equal(incidents[0]?.severity, "critical");
    assert.equal(incidents[0]?.enforced, false);
    assert.equal(incidents[0]?.evidence_count, 1);
    sent(calls[0], "GET", "/api/v1/swarm/incidents?status=open&limit=10");

    assert.deepEqual((await radar.listIncidents()).incidents, []);
    sent(calls[1], "GET", "/api/v1/swarm/incidents");

    const one = await radar.getIncident(INCIDENT_ID);
    assert.equal(one.evidence[0]?.event_ids[0], "key-1");
    assert.equal(one.evidence[0]?.flags, undefined);
    assert.equal(one.timeline[0]?.actor_id, "ip:203.0.113.7");
    sent(calls[2], "GET", `/api/v1/swarm/incidents/${INCIDENT_ID}`);

    assert.equal((await radar.closeIncident(INCIDENT_ID)).status, "closed");
    sent(calls[3], "POST", `/api/v1/swarm/incidents/${INCIDENT_ID}/close`);
  });

  it("reads a finding's flags, through and sources, and which kinds of evidence an action comes from", async () => {
    const spray = { detector: "credential_spray", score: 0.9, summary: "6 identities were refused from 203.0.113.7 and 1 then got through.", surfaces: ["okta:acme.okta.com"], actors: ["okta:00u1", "okta:00u2", "okta:00u3", "okta:00u4", "okta:00u5", "okta:00u6"], artifacts: ["user.session.start"], event_ids: ["o-1", "o-2"], from: incident.first_event_at, to: incident.last_event_at, flags: ["long", "worked"], through: ["okta:00u3"], sources: ["203.0.113.7"] };
    const guessed = { detector: "account_guessing", score: 0.7, summary: "s", surfaces: ["okta:acme.okta.com"], actors: ["okta:00u9"], artifacts: ["user.session.start"], event_ids: ["o-9"], from: incident.first_event_at, to: incident.last_event_at, flags: ["shared", "worked"], sources: ["198.51.100.4"] };
    const detail = {
      ...incident, severity: "high", title: "Credential spray on okta:acme.okta.com", detectors: ["credential_spray", "account_guessing"], surfaces: ["okta:acme.okta.com"], actors: spray.actors,
      recommended_actions: [{ action: "revoke_identity", surface: null, actors: ["okta:00u3"], reason: "It got through after the refusals.", detectors: ["credential_spray"] }, { action: "block_source", surface: null, actors: ["ip:203.0.113.7"], reason: "The address the refusals came from.", detectors: ["credential_spray"] }, { action: "review_actors", surface: null, actors: ["okta:00u9"], reason: "Ask the owner whether the sign-in was theirs.", detectors: ["account_guessing"] }],
      evidence: [spray, guessed], webhook: { type: "swarm.incident.opened", at: "2026-11-20T12:00:07.000Z", delivered: false, attempts: 3 }, timeline: [],
    };
    const { radar, calls } = radarWith([{ status: 200, body: detail }]);
    const one = await radar.getIncident(INCIDENT_ID);
    assert.deepEqual(one.detectors, ["credential_spray", "account_guessing"]);
    assert.deepEqual(one.evidence[0]?.flags, ["long", "worked"]);
    assert.deepEqual(one.evidence[0]?.through, ["okta:00u3"]);
    assert.deepEqual(one.evidence[0]?.sources, ["203.0.113.7"]);
    assert.deepEqual(one.evidence[1]?.flags, ["shared", "worked"]);
    assert.equal(one.evidence[1]?.through, undefined);
    assert.deepEqual(one.recommended_actions[0]?.detectors, ["credential_spray"]);
    assert.equal(one.webhook?.attempts, 3);
    assert.equal(one.enforced, false);
    sent(calls[0], "GET", `/api/v1/swarm/incidents/${INCIDENT_ID}`);
  });

  it("reads an unreadable relay: the detector, its flag, and no action", async () => {
    const relay = { detector: "opaque_relay", score: 0.3, summary: "agent-3 wrote an entry its sender could not read and 2 others read it. Radar cannot read the artifact and cannot say what it holds or whether it is harmful.", surfaces: ["agent-scratch"], actors: ["agent-3", "agent-9", "agent-12"], artifacts: ["notes/handoff-7"], event_ids: ["e-1", "e-2", "e-3"], from: incident.first_event_at, to: incident.last_event_at, flags: ["opaque"] };
    const { radar } = radarWith([{ status: 200, body: { ...incident, severity: "low", title: "Unreadable relay on agent-scratch", detectors: ["opaque_relay"], surfaces: ["agent-scratch"], actors: relay.actors, recommended_actions: [], evidence: [relay], webhook: null, timeline: [] } }]);
    const one = await radar.getIncident(INCIDENT_ID);
    assert.deepEqual(one.detectors, ["opaque_relay"]);
    assert.equal(one.evidence[0]?.detector, "opaque_relay");
    assert.deepEqual(one.evidence[0]?.flags, ["opaque"]);
    assert.deepEqual(one.recommended_actions, []);
    assert.equal(one.severity, "low");
  });

  it("escapes an id in the path", async () => {
    const { radar, calls } = radarWith([{ status: 400, body: { error: "Not an incident id." } }, { status: 400, body: { error: "Not a decoy id." } }]);
    await assert.rejects(radar.getIncident("a/b?c"), OverwingError);
    assert.equal(calls[0]?.url, `${BASE}/api/v1/swarm/incidents/a%2Fb%3Fc`);
    await assert.rejects(radar.retireDecoy("../x"), OverwingError);
    assert.equal(calls[1]?.url, `${BASE}/api/v1/swarm/decoys/..%2Fx`);
  });

  it("lists what a responder reported and reports one more", async () => {
    const stored = { action: "revoke_identity", target: "arn:aws:iam::111122223333:user/svc-reports", status: "done", detail: "rule: quarantine an IAM user; exit 0", by: "responder-east", at: "2026-11-20T12:00:48.000Z" };
    const { radar, calls } = radarWith([
      { status: 200, body: { incident_id: INCIDENT_ID, responses: [stored], contained_in_seconds: 42 } },
      { status: 201, body: { incident_id: INCIDENT_ID, recorded: true, responses: 2, contained_in_seconds: 42 } },
      { status: 201, body: { incident_id: INCIDENT_ID, recorded: true, responses: 3, contained_in_seconds: 42 } },
    ]);
    const listed = await radar.listResponses(INCIDENT_ID);
    assert.equal(listed.responses[0]?.status, "done");
    assert.equal(listed.contained_in_seconds, 42);
    sent(calls[0], "GET", `/api/v1/swarm/incidents/${INCIDENT_ID}/responses`);

    const recorded = await radar.reportResponse(INCIDENT_ID, { action: "block_source", status: "dry_run", target: "ip:203.0.113.7", detail: "would add a deny rule", by: "responder-east" });
    assert.equal(recorded.recorded, true);
    assert.equal(recorded.responses, 2);
    sent(calls[1], "POST", `/api/v1/swarm/incidents/${INCIDENT_ID}/responses`, { action: "block_source", status: "dry_run", target: "ip:203.0.113.7", detail: "would add a deny rule", by: "responder-east" });

    await radar.reportResponse(INCIDENT_ID, { action: "rotate_secrets", status: "skipped" });
    sent(calls[2], "POST", `/api/v1/swarm/incidents/${INCIDENT_ID}/responses`, { action: "rotate_secrets", status: "skipped" });
  });

  it("reads the thresholds and puts the changed parts as they are", async () => {
    const changed = { sweep: { exemptActors: ["svc-backup"], minArtifacts: 40 }, coldStart: { enabled: false }, response: { enabled: true, minSeverity: "critical" as const } };
    const inForce = { ...thresholds, sweep: { ...thresholds.sweep, exemptActors: ["svc-backup"], minArtifacts: 40 }, coldStart: { ...thresholds.coldStart, enabled: false }, response: { enabled: true, minSeverity: "critical", evidence: "observed" } };
    const { radar, calls } = radarWith([
      { status: 200, body: { thresholds, changed: {}, defaults: thresholds } },
      { status: 200, body: { thresholds: inForce, changed, defaults: thresholds } },
      { status: 200, body: { thresholds, changed: {}, defaults: thresholds } },
    ]);
    const before = await radar.getThresholds();
    assert.equal(before.thresholds.sweep.minArtifacts, 20);
    assert.deepEqual(before.changed, {});
    sent(calls[0], "GET", "/api/v1/swarm/config");

    const after = await radar.setThresholds(changed);
    assert.equal(after.thresholds.sweep.minArtifacts, 40);
    assert.equal(after.defaults.sweep.minArtifacts, 20);
    sent(calls[1], "PUT", "/api/v1/swarm/config", changed);

    await radar.setThresholds({});
    sent(calls[2], "PUT", "/api/v1/swarm/config", {});
  });

  it("puts every section of the settings under the API's own names", async () => {
    const changed = {
      windowMinutes: 60, frameworkFingerprint: { enabled: false }, sweep: { prefixWeight: 3, slowArtifacts: 300 }, denialBurst: { minDenied: 20, exemptActors: ["svc-scanner"] }, defenseDisabled: { exemptActors: ["role/teardown"] },
      credentialSpray: { minIdentities: 8, exemptSources: ["203.0.113.10"] }, accountGuessing: { minRefused: 15, slowRefused: 40, minPushes: 2 }, sharedSource: { windowSeconds: 300 }, toolMix: { enabled: true, minFamilies: 4, minRequests: 30 },
      opaqueRelay: { enabled: true, minReaders: 1, minChain: 3, exemptSurfaces: ["vector-store"], exemptActors: ["svc-embeddings"] },
      incident: { exemptSources: ["203.0.113.10"] }, longLook: { windowHours: 72, everyMinutes: 120, secretArtifacts: 40, deniedCalls: 40, refusedSignIns: 80, sprayIdentities: 20 }, feedWatch: { quietHours: 48 }, response: { enabled: true, minSeverity: "high" as const, evidence: "decoy" as const },
    };
    const { radar, calls } = radarWith([{ status: 200, body: { thresholds, changed, defaults: thresholds } }]);
    const state = await radar.setThresholds(changed);
    sent(calls[0], "PUT", "/api/v1/swarm/config", changed);
    assert.equal(state.defaults.toolMix.enabled, false);
    assert.deepEqual(state.defaults.opaqueRelay, { enabled: false, minReaders: 2, minChain: 2, exemptSurfaces: [], exemptActors: [] });
    assert.equal(state.changed.opaqueRelay?.minReaders, 1);
    assert.equal(state.defaults.longLook.windowHours, 48);
    assert.equal(state.defaults.feedWatch.quietHours, 24);
    assert.equal(state.defaults.response.evidence, "observed");
    assert.equal(state.defaults.accountGuessing.minPushes, 3);
    assert.equal(state.defaults.triage, undefined);
    assert.equal(state.changed.feedWatch?.quietHours, 48);
  });

  it("sends a CloudTrail body as it is", async () => {
    const log = { Records: [{ eventSource: "s3.amazonaws.com", eventName: "GetObject", eventTime: "2026-11-20T12:00:00Z", userIdentity: { arn: "arn:aws:iam::111122223333:user/svc-reports" }, requestParameters: { bucketName: "acme-build-artifacts", key: "a.txt" } }] };
    const { radar, calls } = radarWith([{ status: 202, body: { records: 1, accepted: 1, duplicates: 0, skipped: 0 } }]);
    assert.deepEqual(await radar.sendCloudTrail(log), { records: 1, accepted: 1, duplicates: 0, skipped: 0 });
    sent(calls[0], "POST", "/api/v1/swarm/connectors/aws", log);
  });

  it("sends Okta log events as they are: an array, a forwarder's events with their org, and a hook delivery answered with nothing", async () => {
    const log = { uuid: "0b1c2d3e-0000-4000-8000-000000000001", eventType: "user.session.start", published: "2026-11-20T12:00:00.000Z", outcome: { result: "FAILURE", reason: "INVALID_CREDENTIALS" }, actor: { id: "00u1abcdEFGH2ijkl3m4", type: "User" }, client: { ipAddress: "203.0.113.7", userAgent: { rawUserAgent: "python-requests/2.32" } } };
    const taken = { events: 1, accepted: 1, duplicates: 0, skipped: 0, refused: 0 };
    const hook = { eventType: "com.okta.event_hook", source: "https://acme.okta.com/api/v1/eventHooks/who1", data: { events: [log] } };
    const { radar, calls } = radarWith([{ status: 202, body: taken }, { status: 202, body: { ...taken, events: 2, accepted: 1, skipped: 1 } }, { status: 204, body: null }]);

    assert.deepEqual(await radar.sendOktaEvents([log]), taken);
    sent(calls[0], "POST", "/api/v1/swarm/connectors/okta", [log]);

    const forwarded = { org: "acme.okta.com", events: [log, { ...log, uuid: "0b1c2d3e-0000-4000-8000-000000000002", eventType: "user.account.update_profile" }] };
    const answer = await radar.sendOktaEvents(forwarded);
    assert.equal(answer?.events, 2);
    assert.equal(answer?.skipped, 1);
    sent(calls[1], "POST", "/api/v1/swarm/connectors/okta", forwarded);

    assert.equal(await radar.sendOktaEvents(hook), null);
    sent(calls[2], "POST", "/api/v1/swarm/connectors/okta", hook);
  });

  it("sends Entra ID sign-ins as they are, and says the tenant once beside them when given one", async () => {
    const TENANT = "8f6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d";
    const signIn = { id: "66ea54eb-6301-4ee5-be62-ff5a759b0100", createdDateTime: "2026-11-20T12:00:00Z", userId: "1f4d3c2b-0000-4000-8000-00000000000a", ipAddress: "203.0.113.7", status: { errorCode: 50126 } };
    const taken = { records: 1, accepted: 1, duplicates: 0, skipped: 0, refused: 0 };
    const { radar, calls } = radarWith([{ status: 202, body: taken }]);

    const page = { "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#auditLogs/signIns", value: [signIn] };
    assert.deepEqual(await radar.sendEntraSignIns(page), taken);
    sent(calls[0], "POST", "/api/v1/swarm/connectors/entra", page);

    // A bare array with no tenant goes as it is.
    await radar.sendEntraSignIns([signIn]);
    sent(calls[1], "POST", "/api/v1/swarm/connectors/entra", [signIn]);
    await radar.sendEntraSignIns([signIn], {});
    sent(calls[2], "POST", "/api/v1/swarm/connectors/entra", [signIn]);

    // With a tenant, a bare array is wrapped the way the reader takes a page with its tenant said once.
    await radar.sendEntraSignIns([signIn], { tenantId: TENANT });
    sent(calls[3], "POST", "/api/v1/swarm/connectors/entra", { tenantId: TENANT, value: [signIn] });
    await radar.sendEntraSignIns([], { tenantId: TENANT });
    sent(calls[4], "POST", "/api/v1/swarm/connectors/entra", { tenantId: TENANT, value: [] });

    // An object gets the tenant beside what it holds, and one it names itself is left as it is.
    await radar.sendEntraSignIns(page, { tenantId: TENANT });
    sent(calls[5], "POST", "/api/v1/swarm/connectors/entra", { tenantId: TENANT, ...page });
    await radar.sendEntraSignIns({ records: [{ properties: signIn }] }, { tenantId: TENANT });
    sent(calls[6], "POST", "/api/v1/swarm/connectors/entra", { tenantId: TENANT, records: [{ properties: signIn }] });
    const own = { tenantId: "11111111-2222-4333-8444-555555555555", value: [signIn] };
    await radar.sendEntraSignIns(own, { tenantId: TENANT });
    sent(calls[7], "POST", "/api/v1/swarm/connectors/entra", own);
  });

  it("sends Google Workspace login activities as they are", async () => {
    const activity = { id: { time: "2026-11-20T12:00:00.000Z", uniqueQualifier: "-1234567890123456789", applicationName: "login", customerId: "C03az79cb" }, actor: { profileId: "117200475532672775346" }, ipAddress: "203.0.113.7", events: [{ type: "login", name: "login_failure", parameters: [{ name: "login_type", value: "google_password" }] }] };
    const taken = { records: 1, accepted: 1, duplicates: 0, skipped: 0, refused: 0 };
    const { radar, calls } = radarWith([{ status: 202, body: taken }, { status: 202, body: { ...taken, accepted: 0, duplicates: 1 } }]);

    const page = { kind: "admin#reports#activities", items: [activity] };
    assert.deepEqual(await radar.sendGoogleWorkspaceLogins(page), taken);
    sent(calls[0], "POST", "/api/v1/swarm/connectors/google-workspace", page);

    assert.equal((await radar.sendGoogleWorkspaceLogins([activity])).duplicates, 1);
    sent(calls[1], "POST", "/api/v1/swarm/connectors/google-workspace", [activity]);
  });

  it("throws OverwingError for a connector's error answer, with the status and the API's message", async () => {
    const refused = (status: number, error: string, headers?: Record<string, string>) => radarWith([{ status, body: { error }, headers }]).radar;

    await assert.rejects(refused(400, "No Okta log event found.").sendOktaEvents({}), (err: unknown) => err instanceof OverwingError && err.status === 400 && /^No Okta log event found/.test(err.message));
    await assert.rejects(refused(413, "The body is larger than 2,000,000 bytes.").sendOktaEvents([]), (err: unknown) => err instanceof OverwingError && err.status === 413);
    await assert.rejects(refused(400, "At most 1000 records in one request.").sendEntraSignIns([]), (err: unknown) => err instanceof OverwingError && err.status === 400 && err.message === "At most 1000 records in one request.");
    await assert.rejects(refused(402, "Over the month's allowance.").sendEntraSignIns({ value: [] }), (err: unknown) => err instanceof OverwingError && err.status === 402);
    await assert.rejects(refused(400, "No Google Workspace login activity found.").sendGoogleWorkspaceLogins({}), (err: unknown) => err instanceof OverwingError && err.status === 400);
    await assert.rejects(refused(422, "This account has 200 surfaces, the most it may have.").sendGoogleWorkspaceLogins({ items: [] }), (err: unknown) => err instanceof OverwingError && err.status === 422);
    await assert.rejects(refused(403, "This key's scope (\"evaluate\") does not allow POST /api/v1/swarm/connectors/okta.").sendOktaEvents([]), (err: unknown) => err instanceof OverwingError && err.status === 403 && /scope/.test(err.message));
    await assert.rejects(refused(429, "Too many requests. An account may make 120 a minute.", { "Retry-After": "30" }).sendGoogleWorkspaceLogins({ items: [] }), (err: unknown) => err instanceof OverwingError && err.status === 429 && err.retryAfterSeconds === 30);
  });

  it("throws OverwingError for an error answer, with the status and the API's message", async () => {
    const refused = (status: number, error: string, headers?: Record<string, string>) => radarWith([{ status, body: { error }, headers }]).radar;
    const event = { id: "e1", surfaceId: "s", artifactId: "a", actorId: "x", op: "read" as const, ts: 1 };

    await assert.rejects(refused(400, "events[0]: ts is older than 30 days, the longest events are kept.").sendEvents([event]), (err: unknown) => err instanceof OverwingError && err.status === 400 && /^events\[0\]: ts is older/.test(err.message));
    await assert.rejects(refused(402, "Over the month's allowance.").sendEvents([event]), (err: unknown) => err instanceof OverwingError && err.status === 402);
    await assert.rejects(refused(403, "This key's scope (\"swarm\") does not allow GET /api/v1/swarm/incidents. Use a key with scope \"full\".").listIncidents(), (err: unknown) => err instanceof OverwingError && err.status === 403 && /scope/.test(err.message));
    await assert.rejects(refused(404, "No incident with this id on this account.").getIncident(INCIDENT_ID), (err: unknown) => err instanceof OverwingError && err.status === 404 && err.message === "No incident with this id on this account.");
    await assert.rejects(refused(409, "There is already a decoy at this artifact_id on this surface.").registerDecoy({ surfaceId: "s", artifactId: "a", contentHash: "sha256:41bd77aa" }), (err: unknown) => err instanceof OverwingError && err.status === 409);
    await assert.rejects(refused(422, "An incident keeps 50 reports and this one has them.").reportResponse(INCIDENT_ID, { action: "revoke_identity", status: "done" }), (err: unknown) => err instanceof OverwingError && err.status === 422);
    await assert.rejects(refused(400, "Bad thresholds: sweep.minArtifacts Too small.").setThresholds({ sweep: { minArtifacts: 1 } }), (err: unknown) => err instanceof OverwingError && err.status === 400);
    await assert.rejects(refused(503, "Overwing Radar is not switched on for this deployment.").status(), (err: unknown) => err instanceof OverwingError && err.status === 503);
  });

  it("does not wait out a long Retry-After: a 429 on ingest throws with the seconds to wait", async () => {
    const { fetch, calls } = scriptedFetch([{ status: 429, body: { error: "Too many ingest requests." }, headers: { "Retry-After": "30" } }]);
    const radar = new Radar({ apiKey: "ow_live_test", fetch, baseUrl: BASE });
    await assert.rejects(radar.sendEvents([{ id: "e1", surfaceId: "s", artifactId: "a", actorId: "x", op: "read", ts: 1 }]), (err: unknown) => err instanceof OverwingError && err.status === 429 && err.retryAfterSeconds === 30);
    assert.equal(calls.length, 1);
  });

  it("fails before any request when there is no key, for every method", async () => {
    const saved = process.env.OVERWING_API_KEY;
    delete process.env.OVERWING_API_KEY;
    try {
      const { fetch, calls } = scriptedFetch([{ status: 200, body: {} }]);
      for (const radar of [new Radar({ fetch, baseUrl: BASE }), new Overwing({ fetch, baseUrl: BASE }).radar]) {
        const every: Array<() => Promise<unknown>> = [
          () => radar.status(),
          () => radar.sendEvents([{ id: "e1", surfaceId: "s", artifactId: "a", actorId: "x", op: "read", ts: 1 }]),
          () => radar.listSurfaces(),
          () => radar.nameSurface("s"),
          () => radar.listDecoys(),
          () => radar.mintDecoy({ surfaceId: "s" }),
          () => radar.mintDecoy({ surfaceId: "s", kind: "key" }),
          () => radar.registerDecoy({ surfaceId: "s", artifactId: "a", contentHash: "sha256:41bd77aa" }),
          () => radar.retireDecoy(DECOY_ID),
          () => radar.listIncidents(),
          () => radar.getIncident(INCIDENT_ID),
          () => radar.closeIncident(INCIDENT_ID),
          () => radar.listResponses(INCIDENT_ID),
          () => radar.reportResponse(INCIDENT_ID, { action: "revoke_identity", status: "done" }),
          () => radar.getThresholds(),
          () => radar.setThresholds({}),
          () => radar.sendCloudTrail({ Records: [] }),
          () => radar.sendOktaEvents({ org: "acme.okta.com", events: [] }),
          () => radar.sendEntraSignIns([], { tenantId: "8f6b1c2d-3e4f-4a5b-8c6d-7e8f9a0b1c2d" }),
          () => radar.sendGoogleWorkspaceLogins({ items: [] }),
          () => radar.status({ compact: true }),
          () => radar.listSurfaces({ compact: true }),
          () => radar.listIncidents({ compact: true }),
          () => radar.getIncident(INCIDENT_ID, { compact: true }),
          () => radar.listResponses(INCIDENT_ID, { compact: true }),
        ];
        for (const call of every) await assert.rejects(call(), (err: unknown) => err instanceof OverwingError && err.status === 0 && /API key missing/.test(err.message));
      }
      assert.equal(calls.length, 0);
    } finally {
      if (saved) process.env.OVERWING_API_KEY = saved;
    }
  });

  it("reads OVERWING_API_KEY, and is reachable from the main client with its key", async () => {
    const saved = process.env.OVERWING_API_KEY;
    process.env.OVERWING_API_KEY = "ow_live_env";
    try {
      const { fetch, calls } = scriptedFetch([{ status: 200, body: { incidents: [] } }]);
      await new Radar({ fetch, baseUrl: BASE }).listIncidents();
      assert.equal((calls[0]?.init.headers as Record<string, string>).Authorization, "Bearer ow_live_env");
      const ow = new Overwing({ apiKey: "ow_live_test", fetch, baseUrl: BASE });
      assert.ok(ow.radar instanceof Radar);
      await ow.radar.listIncidents({ status: "closed" });
      sent(calls[1], "GET", "/api/v1/swarm/incidents?status=closed");
    } finally {
      if (saved) process.env.OVERWING_API_KEY = saved;
      else delete process.env.OVERWING_API_KEY;
    }
  });
});

describe("Radar compact answers", () => {
  /** Each answer as the API gives it with format=compact, for the full answers the tests above use. */
  const actions = { cols: ["action", "surface", "actors", "reason"], rows: [["rotate_secrets", "ci-secrets", null, "A decoy key kept here was tried."], ["block_source", null, ["ip:203.0.113.7"], "The addresses the decoy key was tried from."]] };
  const QUIET_ID = "swi_BBBBBBBBBBBBBBBBBBBB";
  const compactStatus = {
    product: "Overwing Radar", events_this_month: 12, monitoring: { active: false, status: "none", cancel_at_period_end: false }, pricing: { free_monthly_events: 10_000, monitoring_monthly_events: 10_000_000 }, feed_watch: { enabled: true, quiet_hours: 24 },
    connectors: { cols: ["connector", "last_delivery_at", "deliveries_counted", "quiet", "quiet_after_hours", "notice", "notice_tries"], rows: [["aws", "2026-11-20T11:58:00.000Z", 5, false, 24, null, 0], ["okta", "2026-11-17T18:00:00.000Z", 5, true, 66.9, "undelivered", 2]] },
    limits: { events_per_request: 500, request_bytes: 1_000_000, requests_per_minute: 120, retention_days: 30, surfaces: 200, decoys: 500 },
  };
  const compactList = {
    incidents: {
      cols: ["id", "status", "severity", "title", "detectors", "first_event_at", "last_event_at", "opened_at", "updated_at", "recommended_actions", "enforced", "evidence_count"],
      rows: [
        [INCIDENT_ID, "open", "critical", "A decoy key was tried", ["decoy_credential"], incident.first_event_at, incident.last_event_at, incident.opened_at, incident.updated_at, actions, false, 1],
        [QUIET_ID, "open", "low", "Unreadable relay on agent-scratch", ["opaque_relay"], incident.first_event_at, incident.last_event_at, incident.opened_at, incident.updated_at, null, false, 2],
      ],
    },
    omitted: { fields: ["surfaces", "actors", "responses", "url"], from: "GET /api/v1/swarm/incidents/{id}", tool: "radar_get_incident" },
  };
  const compactDetail = {
    id: INCIDENT_ID, status: "open", severity: "critical", title: "A decoy key was tried", detectors: ["decoy_credential"], surfaces: ["ci-secrets"], actors: ["ip:203.0.113.7"], first_event_at: incident.first_event_at, last_event_at: incident.last_event_at, opened_at: incident.opened_at, updated_at: incident.updated_at,
    recommended_actions: actions, enforced: false, url: incident.url,
    evidence: { cols: ["detector", "score", "summary", "surfaces", "actors", "artifacts", "event_ids", "from", "to"], rows: [["decoy_credential", 1, "s", ["ci-secrets"], ["ip:203.0.113.7"], ["credential:llm-gateway-a1b2c3"], ["key-1"], incident.first_event_at, incident.last_event_at]] },
    timeline: { cols: ["at", "event_id", "actor_id", "op", "surface_id", "artifact_id", "metadata"], rows: [[incident.first_event_at, "key-1", "ip:203.0.113.7", "read", "ci-secrets", "credential:llm-gateway-a1b2c3", { path: "/v1/chat/completions" }]] },
  };
  const compactResponses = { incident_id: INCIDENT_ID, responses: { cols: ["action", "target", "status", "by", "at"], rows: [["block_source", "ip:203.0.113.7", "done", "responder-east", "2026-11-20T12:00:48.000Z"]] }, contained_in_seconds: 42 };
  const compactSurfaces = { surfaces: { cols: ["id", "kind", "label", "created_at", "last_24h"], rows: [["scratch-bucket", "bucket", "Scratch", "2026-11-20T12:00:00.000Z", { events: 40, actors: 3, last_event_at: "2026-11-20T12:00:20.000Z" }], ["vault", "secrets", null, "2026-11-20T12:00:00.000Z", { events: 0, actors: 0 }]] } };

  it("asks each of the five reader calls for format=compact, and for nothing new without the option", async () => {
    const { radar, calls } = radarWith([{ status: 200, body: {} }]);
    await radar.status({ compact: true });
    sent(calls[0], "GET", "/api/v1/swarm?format=compact");
    await radar.listIncidents({ compact: true });
    sent(calls[1], "GET", "/api/v1/swarm/incidents?format=compact");
    await radar.listIncidents({ status: "open", limit: 10, compact: true });
    sent(calls[2], "GET", "/api/v1/swarm/incidents?status=open&limit=10&format=compact");
    await radar.getIncident(INCIDENT_ID, { compact: true });
    sent(calls[3], "GET", `/api/v1/swarm/incidents/${INCIDENT_ID}?format=compact`);
    await radar.listResponses(INCIDENT_ID, { compact: true });
    sent(calls[4], "GET", `/api/v1/swarm/incidents/${INCIDENT_ID}/responses?format=compact`);
    await radar.listSurfaces({ compact: true });
    sent(calls[5], "GET", "/api/v1/swarm/surfaces?format=compact");

    await radar.status();
    await radar.status({});
    await radar.status({ compact: false });
    for (const i of [6, 7, 8]) sent(calls[i], "GET", "/api/v1/swarm");
    await radar.listIncidents({ status: "closed", compact: false });
    sent(calls[9], "GET", "/api/v1/swarm/incidents?status=closed");
    await radar.getIncident(INCIDENT_ID, { compact: false });
    sent(calls[10], "GET", `/api/v1/swarm/incidents/${INCIDENT_ID}`);
    await radar.listResponses(INCIDENT_ID, {});
    sent(calls[11], "GET", `/api/v1/swarm/incidents/${INCIDENT_ID}/responses`);
    await radar.listSurfaces({});
    sent(calls[12], "GET", "/api/v1/swarm/surfaces");
    // An id is still escaped, and the option follows it.
    await radar.getIncident("a/b?c", { compact: true });
    assert.equal(calls[13]?.url, `${BASE}/api/v1/swarm/incidents/a%2Fb%3Fc?format=compact`);
  });

  it("reads the compact status: fields that held nothing are absent, and the connectors are a table", async () => {
    const { radar } = radarWith([{ status: 200, body: compactStatus }]);
    const status = await radar.status({ compact: true });
    assert.equal(status.events_this_month, 12);
    assert.equal(status.monthly_allowance, undefined);
    assert.equal(status.pricing?.drill_usd, undefined);
    assert.deepEqual(status.connectors?.cols.slice(0, 2), ["connector", "last_delivery_at"]);
    const connectors = rowsToObjects<RadarRow<RadarConnectorStatus>>(status.connectors);
    assert.deepEqual(connectors, [
      { connector: "aws", last_delivery_at: "2026-11-20T11:58:00.000Z", deliveries_counted: 5, quiet: false, quiet_after_hours: 24, notice_tries: 0 },
      { connector: "okta", last_delivery_at: "2026-11-17T18:00:00.000Z", deliveries_counted: 5, quiet: true, quiet_after_hours: 66.9, notice: "undelivered", notice_tries: 2 },
    ]);
    assert.equal(connectors[1]?.notice, "undelivered");
  });

  it("reads the compact list of incidents, with what it left out said once", async () => {
    const { radar } = radarWith([{ status: 200, body: compactList }, { status: 200, body: {} }]);
    const answer = await radar.listIncidents({ status: "open", compact: true });
    assert.deepEqual(answer.omitted?.fields, ["surfaces", "actors", "responses", "url"]);
    assert.deepEqual(answer.incidents?.cols.slice(0, 3), ["id", "status", "severity"]);
    const incidents = rowsToObjects<RadarCompactIncidentRow>(answer.incidents);
    assert.deepEqual(incidents.map((i) => `${i.id} ${i.status} ${i.severity} ${i.evidence_count}`), [`${INCIDENT_ID} open critical 1`, `${QUIET_ID} open low 2`]);
    // A table inside a row is objects too, and a place held as null is absent.
    assert.deepEqual(incidents[0]?.recommended_actions, [{ action: "rotate_secrets", surface: "ci-secrets", reason: "A decoy key kept here was tried." }, { action: "block_source", actors: ["ip:203.0.113.7"], reason: "The addresses the decoy key was tried from." }]);
    assert.equal("recommended_actions" in incidents[1]!, false);
    assert.equal(incidents[1]?.enforced, false);
    assert.equal("url" in incidents[0]!, false);

    // With no incident the answer is empty, and an absent table is no objects.
    const none = await radar.listIncidents({ compact: true });
    assert.deepEqual(none, {});
    assert.deepEqual(rowsToObjects(none.incidents), []);
  });

  it("reads one compact incident, its responses and the surfaces", async () => {
    const { radar } = radarWith([{ status: 200, body: compactDetail }, { status: 200, body: compactResponses }, { status: 200, body: { incident_id: INCIDENT_ID } }, { status: 200, body: compactSurfaces }]);
    const one = await radar.getIncident(INCIDENT_ID, { compact: true });
    assert.equal(one.id, INCIDENT_ID);
    assert.equal(one.severity, "critical");
    assert.equal(one.closed_at, undefined);
    assert.equal(one.webhook, undefined);
    assert.deepEqual(rowsToObjects(one.evidence).map((e) => e.detector), ["decoy_credential"]);
    assert.deepEqual(rowsToObjects(one.timeline), [{ at: incident.first_event_at, event_id: "key-1", actor_id: "ip:203.0.113.7", op: "read", surface_id: "ci-secrets", artifact_id: "credential:llm-gateway-a1b2c3", metadata: { path: "/v1/chat/completions" } }]);
    assert.equal(rowsToObjects(one.recommended_actions).length, 2);
    assert.deepEqual(rowsToObjects(one.responses), []);

    const reported = await radar.listResponses(INCIDENT_ID, { compact: true });
    assert.equal(reported.contained_in_seconds, 42);
    assert.deepEqual(rowsToObjects(reported.responses), [{ action: "block_source", target: "ip:203.0.113.7", status: "done", by: "responder-east", at: "2026-11-20T12:00:48.000Z" }]);
    const nothing = await radar.listResponses(INCIDENT_ID, { compact: true });
    assert.deepEqual(rowsToObjects(nothing.responses), []);
    assert.equal(nothing.contained_in_seconds, undefined);

    const surfaces = rowsToObjects<RadarRow<RadarSurface>>((await radar.listSurfaces({ compact: true })).surfaces);
    assert.deepEqual(surfaces, [
      { id: "scratch-bucket", kind: "bucket", label: "Scratch", created_at: "2026-11-20T12:00:00.000Z", last_24h: { events: 40, actors: 3, last_event_at: "2026-11-20T12:00:20.000Z" } },
      { id: "vault", kind: "secrets", created_at: "2026-11-20T12:00:00.000Z", last_24h: { events: 0, actors: 0 } },
    ]);
  });
});

describe("rowsToObjects", () => {
  it("gives one object for each row, a field for each name, in the table's order", () => {
    const objects = rowsToObjects({ cols: ["id", "n", "on"], rows: [["a", 1, true], ["b", 2, false]] });
    assert.deepEqual(objects, [{ id: "a", n: 1, on: true }, { id: "b", n: 2, on: false }]);
    assert.deepEqual(Object.keys(objects[0]!), ["id", "n", "on"]);
  });

  it("leaves out what holds nothing, and keeps false, zero and an empty string", () => {
    assert.deepEqual(rowsToObjects({ cols: ["a", "b", "c", "d", "e", "f", "g"], rows: [[null, [], {}, false, 0, "", undefined]] }), [{ d: false, e: 0, f: "" }]);
    // A row shorter than cols has nothing in the places it lacks.
    assert.deepEqual(rowsToObjects({ cols: ["a", "b"], rows: [["x"], []] }), [{ a: "x" }, {}]);
  });

  it("turns a table inside a row, or inside an object in a row, into objects too", () => {
    const inner = { cols: ["action", "actors"], rows: [["block_source", ["ip:203.0.113.7"]], ["review_actors", null]] };
    assert.deepEqual(rowsToObjects({ cols: ["id", "recommended_actions", "more"], rows: [["i1", inner, { deep: inner, list: [inner] }]] }), [
      { id: "i1", recommended_actions: [{ action: "block_source", actors: ["ip:203.0.113.7"] }, { action: "review_actors" }], more: { deep: [{ action: "block_source", actors: ["ip:203.0.113.7"] }, { action: "review_actors" }], list: [[{ action: "block_source", actors: ["ip:203.0.113.7"] }, { action: "review_actors" }]] } },
    ]);
    // An object that only resembles a table is left as it is: a third member, or a name that is not text.
    assert.deepEqual(rowsToObjects({ cols: ["m"], rows: [[{ cols: ["a"], rows: [[1]], extra: true }], [{ cols: [1], rows: [[1]] }]] }), [{ m: { cols: ["a"], rows: [[1]], extra: true } }, { m: { cols: [1], rows: [[1]] } }]);
  });

  it("gives no objects for a table that is absent, empty, or not a table", () => {
    assert.deepEqual(rowsToObjects(undefined), []);
    assert.deepEqual(rowsToObjects(null), []);
    assert.deepEqual(rowsToObjects({ cols: [], rows: [] }), []);
    assert.deepEqual(rowsToObjects({ cols: ["a"], rows: [] }), []);
    for (const not of [[], [{ a: 1 }], "x", 7, {}, { cols: ["a"] }, { rows: [[1]] }, { cols: "a", rows: [[1]] }, { cols: ["a"], rows: [1] }]) assert.deepEqual(rowsToObjects(not as never), [], JSON.stringify(not));
  });

  it("does not change the table it is given", () => {
    const table = { cols: ["id", "t"], rows: [["a", { cols: ["x"], rows: [[null]] }]] };
    const before = JSON.stringify(table);
    assert.deepEqual(rowsToObjects(table), [{ id: "a", t: [{}] }]);
    assert.equal(JSON.stringify(table), before);
  });
});

describe("verifyRadarWebhook", () => {
  // Not shaped like any provider's secret, on purpose: a scanner cannot tell a made-up value of the real shape from a leak.
  const secret = "made-up-webhook-secret-for-tests";
  const body = JSON.stringify({ type: "swarm.incident.opened", created_at: "2026-11-20T12:00:06.000Z", data: { id: INCIDENT_ID, severity: "critical", response: { requested: false } } });
  const t = 1795348806;
  const now = new Date(t * 1000 + 2_000);
  /** Signed the way the API signs: hex HMAC-SHA256 of "t.body". */
  const sign = (withSecret: string, at: number, payload: string): string => `t=${at},v1=${createHmac("sha256", withSecret).update(`${at}.${payload}`).digest("hex")}`;
  const header = sign(secret, t, body);

  it("accepts a valid signature, over a string or over bytes", async () => {
    assert.equal(await verifyRadarWebhook(secret, header, body, { now }), true);
    assert.equal(await verifyRadarWebhook(secret, header, new TextEncoder().encode(body), { now }), true);
    assert.equal(await verifyRadarWebhook(secret, header, Buffer.from(body), { now: now.getTime() }), true);
    assert.equal(await verifyRadarWebhook(secret, ` v1=${header.split("v1=")[1]} , t=${t} `, body, { now }), true);
    const fresh = Math.floor(Date.now() / 1000);
    assert.equal(await verifyRadarWebhook(secret, sign(secret, fresh, body), body), true);
  });

  it("refuses a wrong secret", async () => {
    assert.equal(await verifyRadarWebhook("another-made-up-secret", header, body, { now }), false);
    assert.equal(await verifyRadarWebhook(secret, sign("another-made-up-secret", t, body), body, { now }), false);
    assert.equal(await verifyRadarWebhook("", header, body, { now }), false);
  });

  it("refuses a changed body, and a timestamp that is not the signed one", async () => {
    assert.equal(await verifyRadarWebhook(secret, header, body.replace("critical", "low"), { now }), false);
    assert.equal(await verifyRadarWebhook(secret, header, `${body} `, { now }), false);
    assert.equal(await verifyRadarWebhook(secret, header.replace(`t=${t}`, `t=${t + 1}`), body, { now }), false);
  });

  it("refuses a stale timestamp, and one too far ahead", async () => {
    assert.equal(await verifyRadarWebhook(secret, header, body, { now: new Date((t + 300) * 1000) }), true);
    assert.equal(await verifyRadarWebhook(secret, header, body, { now: new Date((t + 301) * 1000) }), false);
    assert.equal(await verifyRadarWebhook(secret, header, body, { now: new Date((t - 301) * 1000) }), false);
    assert.equal(await verifyRadarWebhook(secret, header, body, { now: new Date((t + 31) * 1000), toleranceSeconds: 30 }), false);
    assert.equal(await verifyRadarWebhook(secret, header, body, { now: new Date((t + 3600) * 1000), toleranceSeconds: 7200 }), true);
    assert.equal(await verifyRadarWebhook(secret, sign(secret, 1, body), body), false);
  });

  it("refuses a malformed or missing header without throwing", async () => {
    const hex = header.split("v1=")[1]!;
    for (const bad of [null, undefined, "", "garbage", `t=${t}`, `v1=${hex}`, `t=,v1=${hex}`, `t=abc,v1=${hex}`, `t=${t},v1=`, `t=${t},v1=${hex.slice(0, 62)}`, `t=${t},v1=${hex.toUpperCase()}`, `t=${t},v1=${"z".repeat(64)}`, `t=${t},v0=${hex}`, `t=${t};v1=${hex}`]) {
      assert.equal(await verifyRadarWebhook(secret, bad, body, { now }), false, `header ${JSON.stringify(bad)}`);
    }
  });
});

describe("Radar webhooks", () => {
  const secret = "made-up-webhook-secret-for-tests";
  const created_at = "2026-11-20T12:00:06.000Z";
  const data = {
    id: INCIDENT_ID, status: "open", severity: "critical", title: "A decoy key was tried", detectors: ["decoy_credential"], surfaces: ["ci-secrets"], actors: ["ip:203.0.113.7"], first_event_at: "2026-11-20T12:00:00.000Z", last_event_at: "2026-11-20T12:00:05.000Z",
    recommended_actions: [{ action: "rotate_secrets", surface: "ci-secrets", reason: "A decoy key kept here was tried.", detectors: ["decoy_credential"] }], response: { requested: false }, url: `${BASE}/dashboard/swarm/incidents/${INCIDENT_ID}`,
  };
  /** The seven events, each as the API sends it. */
  const seven: Array<{ type: string; created_at: string; data: Record<string, unknown> }> = [
    { type: "swarm.incident.opened", created_at, data },
    { type: "swarm.incident.updated", created_at, data: { ...data, response: { requested: true, actions: data.recommended_actions, report_to: `${BASE}/api/v1/swarm/incidents/${INCIDENT_ID}/responses` } } },
    { type: "swarm.allowance", created_at, data: { month: "2026-11", used: 8000, allowance: 10_000, state: "warning" } },
    { type: "swarm.scan_truncated", created_at, data: { day: "2026-11-20", scanned: 20_000, window_minutes: 30 } },
    { type: "swarm.long_look_truncated", created_at, data: { day: "2026-11-20", scanned: 50_000, window_hours: 48 } },
    { type: "swarm.connector_quiet", created_at, data: { connector: "okta", last_delivery_at: "2026-11-17T18:00:00.000Z", quiet_for_hours: 66, quiet_after_hours: 66.9 } },
    { type: "swarm.connector_resumed", created_at, data: { connector: "okta", quiet_from: "2026-11-17T18:00:00.000Z", quiet_to: "2026-11-20T12:00:06.000Z", quiet_for_hours: 66, records: 3, accepted: 2 } },
  ];
  const others: unknown[] = [
    { type: "evaluation.completed", created_at, data: { id: "eval_0000000000000001", verdict: "pass" } },
    { type: "swarm.incident.triaged", created_at, data: { ...data, triage: {} } },
    { type: "swarm.something_new", created_at, data: {} },
    { type: "swarm.allowance" }, { type: "swarm.allowance", data: null }, { type: "swarm.allowance", data: "x" }, { data: {} }, { type: 7, data: {} },
    null, undefined, "swarm.allowance", 7, [], ["swarm.allowance"],
  ];

  it("tells the seven Radar events from every other body", () => {
    for (const event of seven) assert.equal(isRadarWebhook(event), true, event.type);
    for (const other of others) assert.equal(isRadarWebhook(other), false, JSON.stringify(other));
  });

  it("tells the incident events and the connector events from the rest", () => {
    assert.deepEqual(seven.filter((e) => isRadarIncidentWebhook(e)).map((e) => e.type), ["swarm.incident.opened", "swarm.incident.updated"]);
    assert.deepEqual(seven.filter((e) => isRadarConnectorWebhook(e)).map((e) => e.type), ["swarm.connector_quiet", "swarm.connector_resumed"]);
    for (const other of others) {
      assert.equal(isRadarIncidentWebhook(other), false, JSON.stringify(other));
      assert.equal(isRadarConnectorWebhook(other), false, JSON.stringify(other));
    }
  });

  it("gives each event its own data once it is told apart", () => {
    /** What a receiver reads of each event. One line for every member of the union. */
    const read = (event: RadarWebhook): string => {
      switch (event.type) {
        case "swarm.incident.opened":
        case "swarm.incident.updated":
          return `${event.data.severity} ${event.data.response.requested ? event.data.response.report_to : "notice"}`;
        case "swarm.allowance":
          return `${event.data.state} ${event.data.used}/${event.data.allowance} ${event.data.month}`;
        case "swarm.scan_truncated":
          return `${event.data.scanned} in ${event.data.window_minutes} min`;
        case "swarm.long_look_truncated":
          return `${event.data.scanned} in ${event.data.window_hours} h`;
        case "swarm.connector_quiet":
          return `${event.data.connector} quiet after ${event.data.quiet_after_hours} h`;
        case "swarm.connector_resumed":
          return `${event.data.connector} back with ${event.data.records}/${event.data.accepted}, first ${event.data.first_delivery_at ?? "none"}`;
      }
    };
    const said = seven.map((event) => (isRadarWebhook(event) ? read(event) : "not Radar's"));
    assert.deepEqual(said, [
      "critical notice",
      `critical ${BASE}/api/v1/swarm/incidents/${INCIDENT_ID}/responses`,
      "warning 8000/10000 2026-11",
      "20000 in 30 min",
      "50000 in 48 h",
      "okta quiet after 66.9 h",
      "okta back with 3/2, first none",
    ]);
    const early = { type: "swarm.connector_resumed", created_at, data: { ...seven[6]!.data, first_delivery_at: "2026-11-19T09:00:00.000Z" } };
    assert.equal(isRadarWebhook(early) && read(early), "okta back with 3/2, first 2026-11-19T09:00:00.000Z");
  });

  it("a receiver checks the signature, branches, and has a 2xx for every event it was sent", async () => {
    const t = 1795348806;
    const now = new Date(t * 1000 + 2_000);
    const sign = (payload: string): string => `t=${t},v1=${createHmac("sha256", secret).update(`${t}.${payload}`).digest("hex")}`;
    /** A receiver as the README writes it: 401 for a bad signature, and 204 for everything that is Overwing's. */
    const receive = async (header: string | null, raw: string): Promise<{ status: number; handled: string | null }> => {
      if (!(await verifyRadarWebhook(secret, header, raw, { now }))) return { status: 401, handled: null };
      const event: unknown = JSON.parse(raw);
      if (isRadarIncidentWebhook(event)) return { status: 204, handled: `incident ${event.data.id}` };
      if (isRadarConnectorWebhook(event)) return { status: 204, handled: `connector ${event.data.connector}` };
      if (isRadarWebhook(event)) return { status: 204, handled: event.type };
      return { status: 204, handled: null };
    };
    const handled: Array<string | null> = [];
    for (const event of [...seven, others[0], others[1], others[2]]) {
      const raw = JSON.stringify(event);
      const answer = await receive(sign(raw), raw);
      assert.equal(answer.status, 204, raw.slice(0, 60));
      handled.push(answer.handled);
    }
    assert.deepEqual(handled, [`incident ${INCIDENT_ID}`, `incident ${INCIDENT_ID}`, "swarm.allowance", "swarm.scan_truncated", "swarm.long_look_truncated", "connector okta", "connector okta", null, null, null]);
    const raw = JSON.stringify(seven[5]);
    assert.deepEqual(await receive(sign(raw), raw.replace("66.9", "24")), { status: 401, handled: null });
    assert.deepEqual(await receive(null, raw), { status: 401, handled: null });
  });
});
