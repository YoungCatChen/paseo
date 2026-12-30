import { join } from "node:path";
import { expect, onTestFinished, test } from "vitest";

import { createTempDirSync, removeTempDirSync } from "../../test-utils/temp-dir.js";
import { createTestLogger } from "../../test-utils/test-logger.js";
import { TestAgentStorage } from "../test-utils/agent-storage.js";
import { createTestAgentClient } from "../test-utils/fake-agent-client.js";
import { AgentManager, type ManagedAgent } from "./agent-manager.js";
import type { AgentStreamEvent } from "./agent-sdk-types.js";

const WORKSPACE_ID = "workspace-mute-test";

interface AttentionEvent {
  reason: "finished" | "error" | "permission";
  attentionTimestamp: Date | null;
}

interface Host {
  manager: AgentManager;
  storage: TestAgentStorage;
  agentId: string;
  attention: AttentionEvent[];
  setLabels(labels: string[] | undefined): void;
  runTurn(turnId: string, terminal?: "turn_completed" | "turn_failed"): Promise<void>;
  emit(event: AgentStreamEvent): void;
}

function waitForLifecycle(
  manager: AgentManager,
  agentId: string,
  lifecycle: ManagedAgent["lifecycle"],
): Promise<void> {
  return new Promise<void>((resolve) => {
    const unsubscribe = manager.subscribe(
      (event) => {
        if (
          event.type === "agent_state" &&
          event.agent.id === agentId &&
          event.agent.lifecycle === lifecycle
        ) {
          unsubscribe();
          resolve();
        }
      },
      { agentId, replayState: false },
    );
  });
}

async function createHost(initialLabels?: string[]): Promise<Host> {
  const cwd = createTempDirSync("agent-manager-mute-workspace-");
  const logger = createTestLogger();
  const storage = new TestAgentStorage(join(cwd, "agents"), logger);
  let labels = initialLabels;
  let emit: ((event: AgentStreamEvent) => void) | undefined;
  const attention: AttentionEvent[] = [];
  const manager = new AgentManager({
    clients: {
      codex: createTestAgentClient("codex", {
        onSession: (session) => {
          emit = (event) => session.emit(event);
        },
      }),
    },
    registry: storage,
    logger,
    onAgentAttention: ({ reason, attentionTimestamp }) =>
      attention.push({ reason, attentionTimestamp }),
    peekWorkspaceLabels: (workspaceId) => (workspaceId === WORKSPACE_ID ? labels : undefined),
  });
  const agent = await manager.createAgent({ provider: "codex", cwd }, undefined, {
    workspaceId: WORKSPACE_ID,
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    removeTempDirSync(cwd);
  });
  const push = (event: AgentStreamEvent): void => {
    if (!emit) throw new Error("session was not created");
    emit(event);
  };

  return {
    manager,
    storage,
    agentId: agent.id,
    attention,
    setLabels: (next) => {
      labels = next;
    },
    emit: push,
    runTurn: async (turnId, terminal = "turn_completed") => {
      const running = waitForLifecycle(manager, agent.id, "running");
      push({ type: "turn_started", provider: "codex", turnId });
      await running;
      if (terminal === "turn_failed") {
        const failed = waitForLifecycle(manager, agent.id, "error");
        push({ type: "turn_failed", provider: "codex", turnId, error: "boom" });
        await failed;
        return;
      }
      const idle = waitForLifecycle(manager, agent.id, "idle");
      push({ type: "turn_completed", provider: "codex", turnId });
      await idle;
    },
  };
}

test("a finish outside a muted workspace marks the agent unread and notifies", async () => {
  const host = await createHost(["Coordinator"]);

  await host.runTurn("turn-1");

  expect(host.manager.getAgent(host.agentId)?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "finished",
  });
  expect(host.attention.map((event) => event.reason)).toEqual(["finished"]);
});

test.each([["mute"], ["Mute"], [" MUTE "]])(
  "a finish in a workspace labeled %j stays read and sends no notification",
  async (label) => {
    const host = await createHost(["Coordinator", label]);

    await host.runTurn("turn-1");
    await host.runTurn("turn-2");

    const agent = host.manager.getAgent(host.agentId);
    expect(agent?.lifecycle).toBe("idle");
    expect(agent?.attention).toEqual({ requiresAttention: false });
    expect(host.attention).toEqual([]);
    await host.manager.flush();
    const persisted = await host.storage.get(host.agentId);
    expect(persisted?.lastStatus).toBe("idle");
    expect(persisted?.requiresAttention ?? false).toBe(false);
  },
);

test("a muted workspace still reports permission requests", async () => {
  const host = await createHost(["mute"]);

  const running = waitForLifecycle(host.manager, host.agentId, "running");
  host.emit({ type: "turn_started", provider: "codex", turnId: "turn-perm" });
  await running;
  host.emit({
    type: "permission_requested",
    provider: "codex",
    turnId: "turn-perm",
    request: { id: "perm-1", provider: "codex", kind: "tool", name: "Read file" },
  });
  await host.manager.flush();

  expect(host.attention.map((event) => event.reason)).toEqual(["permission"]);
  expect(host.manager.getAgent(host.agentId)?.pendingPermissions.has("perm-1")).toBe(true);
});

test("a muted workspace still marks failures unread and notifies", async () => {
  const host = await createHost(["mute"]);

  await host.runTurn("turn-fail", "turn_failed");

  expect(host.manager.getAgent(host.agentId)?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });
  expect(host.attention.map((event) => event.reason)).toEqual(["error"]);
});

test("muting keeps an existing unread finish and unmuting restores finish attention", async () => {
  const host = await createHost();

  await host.runTurn("turn-1");
  const unread = host.manager.getAgent(host.agentId)?.attention;
  expect(unread).toMatchObject({ requiresAttention: true, attentionReason: "finished" });
  expect(host.attention).toHaveLength(1);

  // Muting does not read the agent, and its later finishes send nothing.
  host.setLabels(["mute"]);
  await host.runTurn("turn-2");
  expect(host.manager.getAgent(host.agentId)?.attention).toEqual(unread);
  expect(host.attention).toHaveLength(1);

  // A new failure still outranks the unread finish while muted.
  await host.runTurn("turn-3", "turn_failed");
  expect(host.manager.getAgent(host.agentId)?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "error",
  });
  expect(host.attention.map((event) => event.reason)).toEqual(["finished", "error"]);

  // Once the label is gone and the agent is read, the next finish is unread again.
  host.setLabels(undefined);
  await host.manager.clearAgentAttention(host.agentId);
  await host.runTurn("turn-4");
  expect(host.manager.getAgent(host.agentId)?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "finished",
  });
  expect(host.attention.map((event) => event.reason)).toEqual(["finished", "error", "finished"]);
});

test("a failing label lookup falls back to normal finish attention", async () => {
  const cwd = createTempDirSync("agent-manager-mute-workspace-throw-");
  const logger = createTestLogger();
  let emit: ((event: AgentStreamEvent) => void) | undefined;
  const reasons: string[] = [];
  const manager = new AgentManager({
    clients: {
      codex: createTestAgentClient("codex", {
        onSession: (session) => {
          emit = (event) => session.emit(event);
        },
      }),
    },
    registry: new TestAgentStorage(join(cwd, "agents"), logger),
    logger,
    onAgentAttention: ({ reason }) => reasons.push(reason),
    peekWorkspaceLabels: () => {
      throw new Error("registry unavailable");
    },
  });
  const agent = await manager.createAgent({ provider: "codex", cwd }, undefined, {
    workspaceId: WORKSPACE_ID,
  });
  onTestFinished(async () => {
    await manager.closeAgent(agent.id);
    await manager.flush();
    removeTempDirSync(cwd);
  });

  const running = waitForLifecycle(manager, agent.id, "running");
  emit?.({ type: "turn_started", provider: "codex", turnId: "turn-1" });
  await running;
  const idle = waitForLifecycle(manager, agent.id, "idle");
  emit?.({ type: "turn_completed", provider: "codex", turnId: "turn-1" });
  await idle;

  expect(manager.getAgent(agent.id)?.attention).toMatchObject({
    requiresAttention: true,
    attentionReason: "finished",
  });
  expect(reasons).toEqual(["finished"]);
});
