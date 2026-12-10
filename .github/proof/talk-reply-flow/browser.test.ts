import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import path from "node:path";
import { text } from "node:stream/consumers";
import type { Page } from "playwright";
import { expect, it } from "vitest";
import { signWebhookBody } from "../../../extensions/nextcloud-talk/src/monitor.test-fixtures.ts";
import { ensureGatewayOwnerProfile } from "../../../src/state/user-profiles.ts";
import {
  createOpenAiResponsesModelConfig,
  startOpenAiResponsesModelServer,
} from "../../../test/helpers/openai-responses-model-fixture.ts";
import { writeOpenAiResponsesText } from "../../../test/helpers/openai-responses-sse.ts";
import {
  createOpenClawTestInstance,
  type OpenClawTestInstance,
} from "../../../test/helpers/openclaw-test-instance.ts";
import { runQaGatewayFixture } from "../../../test/helpers/qa-gateway-cleanup.ts";
import { waitForControlUiGatewayReady } from "../test-helpers/control-ui-e2e-readiness.ts";
import { takeControlUiScreenshotFrame } from "../test-helpers/control-ui-e2e-screenshot.ts";
import { controlUiSessionUrl } from "../test-helpers/control-ui-e2e.ts";
import { assertServedUi, chatControls, pairFixture } from "./chat-lifecycle.test-support.ts";
import { connectChatGateway } from "./chat-real-gateway.test-support.ts";
import { createLocalNetworkControlUiContextOptions } from "./control-ui-browser-options.test-support.ts";
import { createControlUiE2eSuite } from "./control-ui-e2e-suite.test-support.ts";

const stage = process.env.TALK_FLOW_STAGE;
if (stage !== "before" && stage !== "after") throw new Error("Expected pinned before/after stage");
const candidate = stage === "after";
const room = "sample-room";
const key = "agent:main:nextcloud-talk:group:" + room;
const first = "Should we use the blue cover?";
const visible = "Yes, use the blue one.";
const withheld = "I will send the updated draft.";
const label = "Reply to Nextcloud message #41";
const privateMarker = "withheld-fixture-only";
const fixtures = [
  { id: "41", message: first },
  { id: "42", message: visible, parent: { id: "41", sender: "alice", message: first } },
  { id: "73", message: withheld, parent: { id: "71", sender: "outside", message: privateMarker } },
] as const;

const secret = randomUUID();
const delivered: string[] = [];
let gateway: OpenClawTestInstance;
let fixtureOrigin: string;
let modelResponses = 0;
let ready: boolean = false;
const suite = createControlUiE2eSuite({
  name: "Talk reply from HTTP ingress through the built Gateway and browser",
  startServerBeforeBrowser: true,
  async startServer() {
    const sink = createServer((req, res) => {
      if (
        req.method !== "POST" ||
        req.url?.split("?")[0] !== "/ocs/v2.php/apps/spreed/api/v1/bot/" + room + "/message"
      ) {
        res.writeHead(404).end();
        return;
      }
      void text(req)
        .then((raw) => {
          const result = JSON.parse(raw);
          delivered.push(String(result.replyTo ?? ""));
          res.writeHead(201, { "content-type": "application/json" }).end(
            JSON.stringify({
              ocs: {
                meta: { status: "ok", statuscode: 201 },
                data: { id: 1000 + delivered.length },
              },
            }),
          );
        })
        .catch(() => res.writeHead(400).end());
    });
    await new Promise<void>((resolve, reject) => {
      sink.once("error", reject);
      sink.listen(0, "127.0.0.1", resolve);
    });
    const addr = sink.address();
    if (!addr || typeof addr === "string") throw new Error("Fixture sink did not bind");
    fixtureOrigin = "http://127.0.0.1:" + addr.port;
    let model: Awaited<ReturnType<typeof startOpenAiResponsesModelServer>> | undefined;
    const close = () =>
      runQaGatewayFixture(
        () => gateway?.cleanup(),
        () =>
          runQaGatewayFixture(
            () => model?.close(),
            async () => {
              sink.closeAllConnections();
              await new Promise<void>((resolve, reject) =>
                sink.close((err) => (err ? reject(err) : resolve())),
              );
            },
          ),
      );
    try {
      model = await startOpenAiResponsesModelServer({
        modelId: "sample",
        bindError: "Fixture model did not bind",
        onRequest: async (req, res) => {
          await text(req);
          const n = ++modelResponses;
          writeOpenAiResponsesText(res, {
            text: "[[reply_to_current]] Noted.",
            messageId: "sample-" + n,
            responseId: "answer-" + n,
          });
        },
      });
      const conf = createOpenAiResponsesModelConfig({
        baseUrl: model.baseUrl,
        providerId: "openai",
        modelId: "sample",
        toolProfile: "minimal",
        reasoning: false,
      });
      gateway = await createOpenClawTestInstance({
        name: "talk-reply-isolated",
        entrypoint: ["dist/index.js"],
        config: {
          ...conf,
          gateway: {
            bind: "loopback",
            controlUi: { enabled: true, root: path.resolve("dist/control-ui") },
          },
          update: { checkOnStart: false },
          cron: { enabled: false },
          hooks: { enabled: false },
          agents: {
            defaults: { ...conf.agents?.defaults, utilityModel: "" },
            entries: { main: { identity: { name: "Assistant" } } },
          },
          models: { ...conf.models, catalogRefresh: { enabled: false } },
          tools: { profile: "minimal", deny: ["*"] },
          plugins: {
            allow: ["openai", "nextcloud-talk"],
            entries: { "nextcloud-talk": { enabled: true } },
            slots: { memory: "none" },
          },
          channels: {
            defaults: { contextVisibility: "allowlist" },
            "nextcloud-talk": {
              enabled: true,
              baseUrl: fixtureOrigin,
              botSecret: secret,
              dmPolicy: "disabled",
              groupPolicy: "allowlist",
              groupAllowFrom: ["users/alice"],
              rooms: { [room]: { requireMention: false } },
              network: { dangerouslyAllowPrivateNetwork: true },
            },
          },
        },
        env: {
          VITEST: undefined,
          OPENCLAW_TEST_MINIMAL_GATEWAY: undefined,
          OPENCLAW_SKIP_CHANNELS: undefined,
          OPENCLAW_SKIP_PROVIDERS: undefined,
          OPENCLAW_DISABLE_BUNDLED_PLUGINS: undefined,
          OPENCLAW_BUNDLED_PLUGINS_DIR: path.resolve("dist/extensions"),
          NEXTCLOUD_TALK_BOT_SECRET: undefined,
          NEXTCLOUD_TALK_API_PASSWORD: undefined,
          OPENAI_API_KEY: undefined,
          GH_TOKEN: undefined,
          GITHUB_TOKEN: undefined,
        },
      });
      ensureGatewayOwnerProfile("Synthetic viewer", { env: gateway.env });
      await gateway.startGateway();
      return { baseUrl: "http://127.0.0.1:" + gateway.port + "/", close };
    } catch (err) {
      return runQaGatewayFixture(async (): Promise<never> => {
        throw err;
      }, close);
    }
  },
});

async function postFixture(index: 0 | 1 | 2) {
  if (!ready) throw new Error("Disposable channel has not started");
  const f = fixtures[index];
  const body = JSON.stringify({
    type: "Create",
    actor: { type: "Person", id: "users/alice", name: "Alice" },
    target: { type: "Collection", id: room, name: "Cover review" },
    object: {
      type: "Note",
      id: f.id,
      name: f.message,
      content: f.message,
      mediaType: "text/plain",
      ...("parent" in f
        ? {
            inReplyTo: {
              type: "Note",
              actor: { type: "Person", id: "users/" + f.parent.sender, name: f.parent.sender },
              object: { type: "Note", id: f.parent.id, content: f.parent.message },
            },
          }
        : {}),
    },
  });
  const req = signWebhookBody(body, secret);
  const res = await fetch("http://127.0.0.1:" + gateway.port + "/nextcloud-talk-webhook", {
    method: "POST",
    body: req.body,
    headers: { ...req.headers, "x-nextcloud-talk-backend": fixtureOrigin },
    redirect: "error",
    signal: AbortSignal.timeout(10_000),
  });
  expect(res.status, "Talk HTTP status for synthetic message " + f.id).toBe(200);
  expect(res.headers.get("x-openclaw-delivery-accepted")).toBe("durable");
}

async function observe(page: Page, message: string, expectedLabel: boolean, image: string) {
  const { pane } = chatControls(page);
  const matchingBubble = page.locator(".chat-bubble").filter({ hasText: message });
  const group = pane.locator(".chat-group.user").filter({ has: matchingBubble });
  const bubble = group.locator(matchingBubble);
  await bubble.waitFor({ state: "visible", timeout: 45_000 });
  expect(await group.count()).toBe(1);
  const lines = group.locator(".chat-reply-attribution");
  if (expectedLabel) {
    await lines.getByText(label, { exact: true }).waitFor();
    expect(await lines.count()).toBe(1);
    expect(await lines.locator("a, button, [role=button], [role=link]").count()).toBe(0);
  } else {
    expect(await lines.filter({ hasText: "Reply to Nextcloud message" }).count()).toBe(0);
  }
  expect(await pane.getByText("Reply to Nextcloud message #71", { exact: true }).count()).toBe(0);
  expect(await pane.getByText(privateMarker, { exact: false }).count()).toBe(0);
  const thread = pane.locator(".chat-thread").first();
  const shot = await takeControlUiScreenshotFrame(
    page,
    thread,
    expectedLabel ? [bubble, lines] : [bubble],
    {
      elements: [thread],
      scrollTo: group,
      animations: "disabled",
    },
  );
  await writeFile(path.join(suite.artifactDir, image + ".png"), shot.elements[0]!.png);
}

suite.define(() => {
  it("observes visible and policy-withheld parents through real ingress, history, and UI", async (test) => {
    const client = await connectChatGateway(gateway, test.signal);
    try {
      await expect
        .poll(
          async () => {
            const status = await client.request<{
              channelAccounts: Record<string, Array<{ running?: boolean }>>;
            }>("channels.status", {});
            return status.channelAccounts?.["nextcloud-talk"]?.some((a) => a.running === true);
          },
          { timeout: 30_000 },
        )
        .toBe(true);
      ready = true;
      const history = async (id: string) => {
        const h = await client.request<{
          messages: Array<{
            role: string;
            content: unknown;
            __openclaw?: {
              id?: string;
              externalReply?: { channelLabel: string; messageId: string };
              replyToId?: string;
              transport?: { messageId?: string };
            };
          }>;
        }>("chat.history", { sessionKey: key, limit: 24 });
        return h.messages.filter(
          (m) => m.role === "user" && m.__openclaw?.transport?.messageId === id,
        );
      };
      const waitForReply = async (id: string) => {
        await expect
          .poll(() => delivered.includes(id), {
            timeout: 60_000,
            message: "Reply addressed to synthetic current message " + id,
          })
          .toBe(true);
        await expect.poll(async () => (await history(id)).length, { timeout: 20_000 }).toBe(1);
      };
      await postFixture(0);
      await waitForReply("41");
      await suite.withPage(
        {
          ...createLocalNetworkControlUiContextOptions(),
          colorScheme: "light",
          reducedMotion: "reduce",
          viewport: { width: 1120, height: 850 },
        },
        async ({ page }) => {
          await pairFixture(page, gateway);
          await page.goto(controlUiSessionUrl(suite.server.baseUrl, key));
          await waitForControlUiGatewayReady(page);
          await assertServedUi(page, suite.server.baseUrl);
          await chatControls(page)
            .pane.locator(".chat-group.user .chat-bubble")
            .filter({ hasText: first })
            .waitFor();
          await postFixture(1);
          await waitForReply("42");
          const [shown] = await history("42");
          expect(shown?.__openclaw?.externalReply).toEqual(
            candidate ? { channelLabel: "Nextcloud", messageId: "41" } : undefined,
          );
          expect(shown?.__openclaw?.id).not.toBe("41");
          expect(shown?.__openclaw?.replyToId).toBeUndefined();
          await observe(page, visible, candidate, stage + "-visible");
          await page.reload();
          await waitForControlUiGatewayReady(page);
          await observe(page, visible, candidate, stage + "-reload");
          await postFixture(2);
          await waitForReply("73");
          const [hidden] = await history("73");
          expect(hidden?.__openclaw?.externalReply).toBeUndefined();
          expect(JSON.stringify(hidden?.content)).not.toContain(privateMarker);
          await observe(page, withheld, false, stage + "-withheld");
          expect(delivered).toEqual(["41", "42", "73"]);
          await writeFile(
            path.join(suite.artifactDir, stage + "-receipt.json"),
            JSON.stringify(
              {
                stage,
                fixture:
                  "synthetic signed Talk HTTP requests, local model and delivery sink; real Gateway, transcript, browser and served bundle",
                durableHttpAcknowledgements: fixtures.map((f) => f.id),
                permittedUserTurn: {
                  current: shown.__openclaw?.transport?.messageId,
                  parent: shown.__openclaw?.externalReply?.messageId ?? null,
                },
                withheldUserTurn: {
                  current: hidden.__openclaw?.transport?.messageId,
                  parent: hidden.__openclaw?.externalReply?.messageId ?? null,
                },
                outboundTargets: delivered,
                onlyPlainVisibleLabel: candidate,
                afterReloadChecked: true,
                checkedNoWithheldLabel: true,
              },
              null,
              2,
            ),
          );
        },
      );
    } finally {
      await client.stopAndWait();
    }
  }, 210_000);
});
