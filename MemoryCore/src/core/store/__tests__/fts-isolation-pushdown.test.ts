/**
 * 「先 LIMIT 后按身份过滤」窗口截断回归钉（2026-12-06 live 事故）。
 *
 * live 形态：共享主库里所有者只占少数行（178/670），其余是他人的行；预取
 * limit=5 时旧实现 `LIMIT limit*5` 只在 SQL 截窗、`rowMatchesIsolation` 在 JS
 * 里事后过滤——对侧行占满窗口后本侧真实命中被整体挤出（实测简报类查询返回 0、
 * 真实匹配 49；查询越聚焦越容易空）。
 *
 * 钉：带 IsolationFilter 的 FTS 检索必须把身份条件下推进 SQL WHERE——对侧行
 * 无论多少条都不得消耗本侧的结果窗口；rowMatchesIsolation 仅作事后安全网保留。
 *
 * 夹具取向：对侧行用最短同词内容（BM25 长度归一下必然排在更前），保证旧实现
 * 下窗口被确定性占满、本侧行 0 命中——红灯是确定性的，不是概率性的。
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";

import { VectorStore } from "../sqlite/memory-store.js";
import { buildFtsQuery } from "../tokenize.js";
import type { MemoryRecord } from "../../record/l1-writer.js";

const tmpDirs: string[] = [];

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

async function makeStore(): Promise<VectorStore> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "fts-iso-"));
  tmpDirs.push(dir);
  const store = new VectorStore(path.join(dir, "vectors.db"), 0);
  await store.init();
  return store;
}

function fts(text: string): string {
  const q = buildFtsQuery(text);
  if (!q) throw new Error(`empty FTS query for: ${text}`);
  return q;
}

const now = () => new Date().toISOString();

function makeL1(id: string, content: string, over?: Partial<MemoryRecord>): MemoryRecord {
  const ts = now();
  return {
    id,
    content,
    type: "persona",
    priority: 50,
    scene_name: "",
    source_message_ids: [],
    metadata: {},
    timestamps: [ts],
    createdAt: ts,
    updatedAt: ts,
    sessionKey: "sk-pushdown",
    sessionId: "sid-pushdown",
    ...over,
  };
}

function makeL0(id: string, text: string, over?: Record<string, unknown>) {
  return {
    id,
    sessionKey: "sk-pushdown",
    sessionId: "sid-pushdown",
    role: "user",
    messageText: text,
    recordedAt: now(),
    timestamp: Date.now(),
    ...over,
  } as Parameters<VectorStore["upsertL0"]>[0];
}

/** 最短同词对侧行：BM25 长度归一下必然压过更长的本侧行。 */
const FOREIGN_TOKENS = "keyword alpha";

describe("sqlite FTS isolation pushdown (window starvation regression)", () => {
  it("searchL1Fts: 30 short foreign rows must not crowd owner rows out of the limit=5 window", async () => {
    const store = await makeStore();
    try {
      for (let i = 0; i < 30; i++) {
        await store.upsertL1(
          makeL1(`l1-foreign-${i}`, FOREIGN_TOKENS, { userId: "someone-else" }),
        );
      }
      const ownerIds = new Set<string>();
      for (let i = 0; i < 3; i++) {
        const id = `l1-owner-${i}`;
        ownerIds.add(id);
        await store.upsertL1(
          makeL1(
            id,
            `${FOREIGN_TOKENS} owner playbook for the weekly teaching workflow step ${i} with extra length`,
            { userId: "owner" },
          ),
        );
      }

      // Sanity: no filter → foreign short rows dominate (fixture is live-shaped).
      const unfiltered = store.searchL1Fts(fts("keyword alpha"), 5);
      expect(unfiltered.length).toBe(5);
      expect(unfiltered.every((r) => !r.record_id.startsWith("l1-owner-"))).toBe(true);

      // The pin: identity filter must be pushed below LIMIT.
      const hits = store.searchL1Fts(fts("keyword alpha"), 5, { userId: "owner" });
      expect(hits.map((r) => r.record_id).sort()).toEqual([...ownerIds].sort());
      expect(hits.every((r) => r.user_id === "owner")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("searchL0Fts: same starvation shape on L0 conversation messages", async () => {
    const store = await makeStore();
    try {
      for (let i = 0; i < 30; i++) {
        await store.upsertL0(
          makeL0(`l0-foreign-${i}`, FOREIGN_TOKENS, { userId: "someone-else" }),
        );
      }
      const ownerIds = new Set<string>();
      for (let i = 0; i < 3; i++) {
        const id = `l0-owner-${i}`;
        ownerIds.add(id);
        await store.upsertL0(
          makeL0(
            id,
            `${FOREIGN_TOKENS} owner follow-up question about lesson pacing ${i} with extra length`,
            { userId: "owner" },
          ),
        );
      }

      const hits = store.searchL0Fts(fts("keyword alpha"), 5, { userId: "owner" });
      expect(hits.map((r) => r.record_id).sort()).toEqual([...ownerIds].sort());
      expect(hits.every((r) => r.user_id === "owner")).toBe(true);
    } finally {
      store.close();
    }
  });

  it("multi-dimension filter (team+agent+user) is fully pushed into the WHERE clause", async () => {
    const store = await makeStore();
    try {
      for (let i = 0; i < 12; i++) {
        await store.upsertL1(
          makeL1(`l1-mix-${i}`, FOREIGN_TOKENS, {
            teamId: "t1",
            agentId: "a1",
            userId: "someone-else",
          }),
        );
      }
      await store.upsertL1(
        makeL1("l1-mix-owner", `${FOREIGN_TOKENS} owner note with extra length`, {
          teamId: "t1",
          agentId: "a1",
          userId: "owner",
        }),
      );
      await store.upsertL1(
        makeL1("l1-mix-other-team", FOREIGN_TOKENS, {
          teamId: "t2",
          agentId: "a1",
          userId: "owner",
        }),
      );

      const hits = store.searchL1Fts(fts("keyword alpha"), 5, {
        teamId: "t1",
        agentId: "a1",
        userId: "owner",
      });
      expect(hits.map((r) => r.record_id)).toEqual(["l1-mix-owner"]);
    } finally {
      store.close();
    }
  });

  it("no filter keeps legacy behavior: plain top-limit by rank", async () => {
    const store = await makeStore();
    try {
      for (let i = 0; i < 7; i++) {
        await store.upsertL1(makeL1(`l1-plain-${i}`, i === 0 ? FOREIGN_TOKENS : `${FOREIGN_TOKENS} filler ${i}`, {}));
      }
      const hits = store.searchL1Fts(fts("keyword alpha"), 2);
      expect(hits.length).toBe(2);
      expect(hits[0].record_id).toBe("l1-plain-0");
    } finally {
      store.close();
    }
  });
});
