"""Scheduled-turn memory knobs: the ``memory_write`` capture policy and the
prefetch shaping (persona compression + scene-block hint).

2026-12-06 cron recall study + operator ruling:
  - a captured cron task book re-enters recall as self-echo; only the weekly
    report is worth persisting and only its output → ``sync_turn`` accepts
    ``memory_write`` (``{"mode": "none"}`` skips capture, ``{"mode":
    "output_only", "label": ...}`` replaces the user side with the label) and
    keeps full capture as the fail-open default;
  - the generated persona inlines every scene body (~10.5k of 12.1k chars) —
    the injection view drops the inlined index (doctrine kept) and re-injects
    the ONE body the query points at as ``<scene-block>``.

The ``memory_write`` kwarg must stay an explicit KEYWORD_ONLY sync_turn
parameter: Hermes forwards it only when the provider signature names it.
Tests use mocks for the supervisor / client (same style as the identity suite).

2026-12-08 owner ruling D4 (option B): the scene gate rose to **3** shared
bigrams so everyday-word pairings in human asks stayed below the bar; the
``.md`` suffix is stripped before separator splitting (review M-7); prefetch-
level wiring nails added so mutating the injection site itself goes red
(review M-4), with literal-range assertions on both length budgets (M-5).

2026-12-09 owner project D-C: bare 4-char compounds ("师训平台", "每日简报",
"缺书监控") are 3 bigrams BY CONSTRUCTION, so bigram counting could never
reject them (rereview N-11: all three were live HITs). The gate is now
FRAGMENT semantics — shared bigrams must come from ≥2 different query
fragments (whitespace/punctuation bounded mentions), with a whole-title
exception for a single fragment quoting ≥half of a scene name ≥8 chars long.
Accepted residual: casual asks naming two scene words in separate fragments
("缺书 补搜") do hit — the compound-word class was the owner's complaint.

Fixture labels are synthetic (``teacher-*``): real teacher ids never go into this public
repo — neither in fixtures nor in commit messages (2026-12-08 review I-3 / D1).
"""

from __future__ import annotations

import inspect
import re
import threading
from unittest.mock import MagicMock

import pytest

from plugins.memory.memory_tencentdb import (
    MemoryTencentdbProvider,
    _PERSONA_MAX_CHARS,
    _scene_bigrams,
    compress_persona,
    pick_scene_for_query,
)
from plugins.memory.memory_tencentdb.tests.test_multi_user_identity import (
    FakeSupervisor,
    _wait_until,
)


@pytest.fixture()
def fast_watchdog(monkeypatch):
    """Collapse watchdog cadence so teardown joins are snappy (identity-suite parity)."""
    import plugins.memory.memory_tencentdb as mod

    monkeypatch.setattr(mod, "_WATCHDOG_INTERVAL_SECS", 0.05)
    monkeypatch.setattr(mod, "_WATCHDOG_SHUTDOWN_TIMEOUT_SECS", 0.5)
    monkeypatch.setattr(mod, "_RECOVER_COOLDOWN_SECS", 0)
    yield


@pytest.fixture()
def provider_with_fake_supervisor(monkeypatch, fast_watchdog):
    """Yield a provider wired to a FakeSupervisor with a MagicMock client."""
    import plugins.memory.memory_tencentdb as mod

    fake = FakeSupervisor()

    def _factory(*args, **kwargs):
        return fake

    monkeypatch.setattr(mod, "GatewaySupervisor", _factory)
    monkeypatch.setenv("MEMORY_TENCENTDB_GATEWAY_CMD", "fake-cmd")

    provider = MemoryTencentdbProvider()
    provider.initialize(session_id="cron-policy-session", user_id="test-user")
    provider._fake = fake  # attach for test access

    assert _wait_until(lambda: provider._gateway_available, timeout=2.0)

    try:
        yield provider
    finally:
        provider.shutdown()


# ---------------------------------------------------------------------------
# sync_turn: the memory_write capture policy
# ---------------------------------------------------------------------------


def test_sync_turn_signature_declares_memory_write():
    """Hermes gates the kwarg on the provider signature — it must be explicit."""
    params = inspect.signature(MemoryTencentdbProvider.sync_turn).parameters
    assert params["memory_write"].kind is inspect.Parameter.KEYWORD_ONLY


@pytest.fixture()
def _capture(provider_with_fake_supervisor):
    """Return (provider, client) with a clean conversation_add mock."""
    provider = provider_with_fake_supervisor
    client = provider._fake.client
    client.conversation_add.reset_mock()
    return provider, client


def _wait_sync_done(client, timeout: float = 3.0) -> None:
    import time
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline and client.conversation_add.call_args is None:
        time.sleep(0.02)


class TestSyncTurnMemoryWritePolicy:
    def test_mode_none_skips_capture_entirely(self, _capture):
        provider, client = _capture

        provider.sync_turn("任务书全文……", "产出", session_id="s1", memory_write={"mode": "none"})

        import time
        time.sleep(0.2)
        client.conversation_add.assert_not_called()

    def test_mode_output_only_replaces_user_side_with_label(self, _capture):
        provider, client = _capture

        provider.sync_turn(
            "[CRON HINT …] 缺书自动补搜任务书……", "本周产出：3 份教案",
            session_id="s1", memory_write={"mode": "output_only", "label": "[cron] 教师周报-teacher-f"},
        )
        _wait_sync_done(client)

        messages = client.conversation_add.call_args.kwargs["messages"]
        assert messages[0]["content"] == "[cron] 教师周报-teacher-f"
        assert messages[1]["content"] == "本周产出：3 份教案"

    def test_mode_output_only_without_label_defaults(self, _capture):
        provider, client = _capture

        provider.sync_turn("task book", "out", session_id="s1", memory_write={"mode": "output_only"})
        _wait_sync_done(client)

        assert client.conversation_add.call_args.kwargs["messages"][0]["content"] == "[cron turn]"

    @pytest.mark.parametrize("policy", [None, {}, {"mode": "unknown"}, "none", 42],
                             ids=["absent", "empty-dict", "unknown-mode", "bare-string", "int"])
    def test_no_usable_policy_captures_in_full(self, _capture, policy):
        """Fail-open default: the historical full capture, unchanged."""
        provider, client = _capture

        provider.sync_turn("原始任务书", "产出", session_id="s1", memory_write=policy)
        _wait_sync_done(client)

        messages = client.conversation_add.call_args.kwargs["messages"]
        assert messages[0]["content"] == "原始任务书"
        assert messages[1]["content"] == "产出"


# ---------------------------------------------------------------------------
# prefetch shaping: persona compression
# ---------------------------------------------------------------------------

_DOCTRINE = (
    "# Team Operating Doctrine\n\n## Core Principles\n\n原则正文……\n\n"
    "## Reusable SOPs\n\nSOP 正文……\n"
)
_SCENE_INDEX = (
    "## 🗺️ Scene Navigation (Scene Index)\n\n"
    "### Path: scene_blocks/图书检索-缺书监控与补搜策略.md\n\n补搜词可用编者/编组……\n\n"
    "### Path: scene_blocks/师训平台-每日简报与活跃解读.md\n\n活跃解读方法……\n"
)


class TestCompressPersona:
    def test_drops_the_inlined_scene_index_keeps_the_doctrine(self):
        persona = _DOCTRINE + _SCENE_INDEX
        out = compress_persona(persona)
        assert "Team Operating Doctrine" in out
        assert "Reusable SOPs" in out
        assert "Scene Navigation" not in out
        assert "补搜词可用编者" not in out
        assert len(out) < len(persona) - 50

    def test_a_higher_level_section_after_the_index_survives(self):
        persona = _DOCTRINE + _SCENE_INDEX + "\n# Appendix\n\n附则正文\n"
        out = compress_persona(persona)
        assert "Appendix" in out
        assert "附则正文" in out
        assert "Scene Navigation" not in out

    def test_persona_without_the_index_passes_through(self):
        assert compress_persona(_DOCTRINE) == _DOCTRINE

    def test_length_cap_even_without_an_index(self):
        persona = "# Persona\n\n" + ("很长的一行。" * 2000)
        out = compress_persona(persona)
        assert len(out) <= _PERSONA_MAX_CHARS + 60
        assert out.startswith("# Persona")

    def test_length_cap_holds_at_literal_bounds(self):
        """M-5: the 6000 cap is nailed by literal bounds, not self-comparison —
        mutating _PERSONA_MAX_CHARS in either direction goes red."""
        persona = "# Persona\n\n" + ("很长的一行。" * 2000)  # 14 000 chars, no index
        out = compress_persona(persona)
        assert 6000 < len(out) <= 6100

    def test_length_cap_just_over_line(self):
        """Info 2（12-08 复审）：「刚过帽线」区间成钉——触发阈值本身就是帽
        （``len > _PERSONA_MAX_CHARS``），不是帽+1500。12k/14k 的大输入在触发线被
        抬高后照样被裁（P-C5 变异因此幸存），这条刚过线的输入不会。"""
        persona = "# Persona\n\n" + ("较长的一行。" * 1000)  # 6 010 chars——刚过 6 000
        assert _PERSONA_MAX_CHARS < len(persona) <= _PERSONA_MAX_CHARS + 100
        out = compress_persona(persona)
        assert len(out) <= _PERSONA_MAX_CHARS + 60
        assert out.endswith("[…persona trimmed to the injection budget]")

    def test_empty_persona_stays_empty(self):
        assert compress_persona("") == ""


# ---------------------------------------------------------------------------
# prefetch shaping: the scene-block hint
# ---------------------------------------------------------------------------


class TestPickSceneForQuery:
    SCENES = [
        "AI学习工具-信息溯源与素材评估.md",
        "图书检索-缺书监控与补搜策略.md",
        "家校协作-分工节奏与沟通机制.md",
        "小学英语课-教学设计与检测闭环.md",
        "师训平台-学习路径推荐.md",
        "师训平台-每日简报与活跃解读.md",
        "微信文章-抓取入库流程.md",
    ]

    def test_bare_compound_words_stay_below_the_bar(self):
        """D-C (2026-12-09): a bare 4-char compound is ONE fragment — it shares 3
        bigrams by construction, so the old bigram-count gate could never reject
        it (rereview N-11: all three were live HITs). Fragment semantics reject it."""
        for q in ("师训平台是什么", "每日简报怎么写", "缺书监控"):
            assert pick_scene_for_query(q, self.SCENES) is None, q

    def test_two_fragment_mentions_hit(self):
        """The new lower bound: two separate mentions of the scene's words.
        "缺书监控 补搜" = 2 fragments → hit; "缺书监控" alone stays out."""
        assert pick_scene_for_query("缺书监控 补搜", self.SCENES) == "图书检索-缺书监控与补搜策略.md"

    def test_whole_title_typed_as_one_run_hits(self):
        """Owner ruling: a single fragment quoting ≥half of a long title IS the
        title itself ("查缺书监控补搜策略" = 6/12 bigrams = the 0.5 bar exactly)."""
        assert pick_scene_for_query("查缺书监控补搜策略", self.SCENES) == "图书检索-缺书监控与补搜策略.md"
        assert pick_scene_for_query("看看师训平台每日简报活跃解读", self.SCENES) == "师训平台-每日简报与活跃解读.md"

    def test_partial_title_below_quote_ratio_stays_out(self):
        # "缺书监控策略" = 缺书,书监,监控,策略 = 4/12 ≈ 0.33 < 0.5 — the mutation
        # discriminator for _SCENE_TITLE_QUOTE_RATIO (0.3 would wrongly hit).
        assert pick_scene_for_query("缺书监控策略", self.SCENES) is None

    def test_short_scene_names_do_not_get_the_quote_exception(self):
        # "师训平台.md" cleans to 4 chars — without the ≥8-char guard the quote
        # exception would fire on ANY query containing the platform name.
        short = ["师训平台.md"]
        assert pick_scene_for_query("师训平台是什么", short) is None
        # two separate mentions still work on a short name
        assert pick_scene_for_query("师训平台 平台是什么", short) == "师训平台.md"

    def test_brief_query_picks_the_brief_scene(self):
        assert pick_scene_for_query("师训平台 活跃教师 登录 学习时长 解读", self.SCENES) == "师训平台-每日简报与活跃解读.md"

    def test_unrelated_query_picks_nothing(self):
        assert pick_scene_for_query("帮我看看这个报错日志", self.SCENES) is None

    def test_empty_scenes_or_query_picks_nothing(self):
        assert pick_scene_for_query("缺书 补搜", []) is None
        assert pick_scene_for_query("", self.SCENES) is None

    def test_punctuation_joined_words_are_two_fragments(self):
        """评审 M-2 (2026-12-28)：切分集与 ``_clean_scene_name`` 的 ``[\\s\\-./_]+``
        对齐——补全 ASCII 标点后，「缺书-补搜」「缺书/补搜」与空格形同为两个片段
        （此前连字符 / 斜杠形算 1 片段、不过闸，与文档「空白 + CJK/ASCII 标点」
        的口径相悖）。"""
        for q in ("缺书-补搜", "缺书/补搜", "缺书、补搜"):
            assert pick_scene_for_query(q, self.SCENES) == "图书检索-缺书监控与补搜策略.md", q

    def test_same_word_across_two_fragments_is_an_accepted_residual(self):
        """评审 M-3 (2026-12-28) **接受残余**成文钉：闸计的是「含场景双字的片段
        数」，不是相异双字——同词分写两片段（「平台 平台怎么登」）按两提及过闸。
        D-C 口径下的已知行为，收紧需新的所有者裁定；本钉锁现状防无意识漂移。"""
        short = ["师训平台.md"]
        assert pick_scene_for_query("平台 平台怎么登", short) == "师训平台.md"


class TestSceneBigramsSuffixHandling:
    r"""M-7: ``.md`` is stripped as a suffix FIRST — the old separator class
    ``[\s\-.md/_]+`` also deleted the LETTERS m/d, mangling "meds.md" → "es"."""

    def test_md_suffix_is_not_bigram_relevant(self):
        assert _scene_bigrams("meds.md") == _scene_bigrams("meds")
        assert _scene_bigrams("classroom-management.md") == _scene_bigrams("classroom-management")

    def test_letters_m_and_d_stay_in_the_bigrams(self):
        assert _scene_bigrams("meds") == {"me", "ed", "ds"}


# ---------------------------------------------------------------------------
# prefetch shaping: the wiring itself (review M-4 — function-level tests above
# stayed green when the injection site was mutated)
# ---------------------------------------------------------------------------

_PERSONA = _DOCTRINE + _SCENE_INDEX
_WIRING_SCENES = [
    "scene_blocks/图书检索-缺书监控与补搜策略.md",
    "scene_blocks/师训平台-每日简报与活跃解读.md",
]


class TestPrefetchSceneWiring:
    def _wire_client(self, provider, scene_body: str = "") -> MagicMock:
        client = provider._fake.client
        client._timeout = 5
        client.atomic_search.return_value = {"code": 0, "data": {"items": []}}
        client.core_read.return_value = {"code": 0, "data": {"content": _PERSONA}}
        client.scenario_ls.return_value = {
            "code": 0,
            "data": {"entries": [{"path": p} for p in _WIRING_SCENES]},
        }
        client.scenario_read.return_value = {"code": 0, "data": {"content": scene_body}}
        client.scenario_read.reset_mock()
        return client

    def test_hit_injects_scene_block_over_compressed_persona(self, _capture):
        provider, client = _capture
        self._wire_client(provider, scene_body="补" * 5000)

        out = provider.prefetch("师训平台 每日简报 活跃解读", session_id="s1")

        assert "<scene-block>" in out
        # the persona must arrive COMPRESSED at the injection site: the inlined
        # index is gone even though the store-side text still has it
        assert "Scene Navigation" not in out.split("<scene-block>")[0]
        # literal budget range (M-5): 5000-char body trimmed into the 4500 slot
        m = re.search(r"<scene-block>\n(.*)\n</scene-block>", out, re.S)
        assert m and 4400 < len(m.group(1)) <= 4600

    def test_below_the_bar_query_skips_the_read(self, _capture):
        provider, client = _capture
        self._wire_client(provider, scene_body="补" * 5000)

        # a bare compound word = one fragment: below both the fragment bar and
        # the title-quote bar (3/12 = 0.25) — no scenario_read may fire
        out = provider.prefetch("缺书监控", session_id="s1")

        assert "<scene-block>" not in out
        client.scenario_read.assert_not_called()
