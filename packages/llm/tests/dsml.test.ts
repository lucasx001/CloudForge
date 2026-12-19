import { describe, expect, test } from "bun:test";
import {
  createDsmlStreamFilter,
  parseDsmlToolCalls,
  stripDsmlMarkup,
} from "../src/providers/deepseek/dsml";

describe("parseDsmlToolCalls", () => {
  test("returns untouched text when no DSML markup is present", () => {
    const input = "普通回答文本，包含 <div class=\"x\">HTML</div> 和 a < b。";
    const result = parseDsmlToolCalls(input);

    expect(result.hasDsml).toBe(false);
    expect(result.cleanText).toBe(input);
    expect(result.toolCalls).toEqual([]);
  });

  test("handles empty input", () => {
    const result = parseDsmlToolCalls("");
    expect(result).toEqual({
      hasDsml: false,
      cleanText: "",
      toolCalls: [],
    });
  });

  test("recovers tool call inside fullwidth wrapper block and coerces parameter types", () => {
    const raw = [
      "我来查看这个文件。",
      "<｜DSML｜function_calls>",
      '<｜DSML｜invoke name="read_file">',
      '<｜DSML｜parameter name="path" string="true">src/index.ts</｜DSML｜parameter>',
      '<｜DSML｜parameter name="startLine" string="false">10</｜DSML｜parameter>',
      '<｜DSML｜parameter name="enabled">true</｜DSML｜parameter>',
      '<｜DSML｜parameter name="ratio">0.5</｜DSML｜parameter>',
      '<｜DSML｜parameter name="nullable">null</｜DSML｜parameter>',
      '<｜DSML｜parameter name="config">{"a":1}</｜DSML｜parameter>',
      '<｜DSML｜parameter name="items">[1,2,3]</｜DSML｜parameter>',
      '<｜DSML｜parameter name="rawNumStr" string="true">42</｜DSML｜parameter>',
      '<｜DSML｜parameter name="badJson" string="false">{not-json</｜DSML｜parameter>',
      "</｜DSML｜invoke>",
      "</｜DSML｜function_calls>",
      "完成。",
    ].join("\n");

    const result = parseDsmlToolCalls(raw);
    expect(result.hasDsml).toBe(true);
    expect(result.cleanText).toBe("我来查看这个文件。\n\n完成。");
    expect(result.toolCalls).toHaveLength(1);

    const call = result.toolCalls[0];
    expect(call.type).toBe("tool_call");
    expect(call.id).toMatch(/^call_dsml_[0-9a-f]{16}$/);
    expect(call.name).toBe("read_file");
    expect(call.args).toEqual({
      path: "src/index.ts",
      startLine: 10,
      enabled: true,
      ratio: 0.5,
      nullable: null,
      config: { a: 1 },
      items: [1, 2, 3],
      rawNumStr: "42",
      badJson: "{not-json",
    });
  });

  test("recovers multiple tool calls across ASCII and repeated pipes", () => {
    const raw = [
      "<|DSML|calls>",
      "<|DSML|invoke name='list_files'>",
      "<|DSML|parameter name='depth'>3</|DSML|parameter>",
      "</|DSML|invoke>",
      "<||DSML||invoke name=\"search_code\">",
      "<||DSML||parameter name=\"query\">hello</||DSML||parameter>",
      "</||DSML||invoke>",
      "</|DSML|calls>",
    ].join("\n");

    const result = parseDsmlToolCalls(raw);
    expect(result.hasDsml).toBe(true);
    expect(result.cleanText).toBe("");
    expect(result.toolCalls.map((c) => c.name)).toEqual([
      "list_files",
      "search_code",
    ]);
    expect(result.toolCalls[0].args).toEqual({ depth: 3 });
    expect(result.toolCalls[1].args).toEqual({ query: "hello" });
  });

  test("recovers bare invoke blocks without outer calls wrapper", () => {
    const raw =
      '前言<｜DSML｜invoke name="git_diff"></｜DSML｜invoke>后记';
    const result = parseDsmlToolCalls(raw);

    expect(result.hasDsml).toBe(true);
    expect(result.cleanText).toBe("前言后记");
    expect(result.toolCalls).toHaveLength(1);
    expect(result.toolCalls[0].name).toBe("git_diff");
    expect(result.toolCalls[0].args).toEqual({});
  });

  test("strips truncated/unclosed DSML tail and stray closing tags", () => {
    const raw =
      "可见内容\n</｜DSML｜calls>\n<｜DSML｜invoke name=\"broken\">\n<｜DSML｜parameter name=\"x\">abc";
    const result = parseDsmlToolCalls(raw);

    expect(result.hasDsml).toBe(true);
    expect(result.cleanText).toBe("可见内容");
    expect(result.toolCalls).toEqual([]);
  });

  test("skips invoke tags without a name attribute", () => {
    const raw = '<｜DSML｜invoke><｜DSML｜parameter name="x">1</｜DSML｜parameter></｜DSML｜invoke>';
    const result = parseDsmlToolCalls(raw);
    expect(result.hasDsml).toBe(true);
    expect(result.cleanText).toBe("");
    expect(result.toolCalls).toEqual([]);
  });
});

describe("stripDsmlMarkup", () => {
  test("returns text unchanged when no DSML markup exists", () => {
    expect(stripDsmlMarkup("hello <world>")).toBe("hello <world>");
    expect(stripDsmlMarkup("")).toBe("");
  });

  test("removes complete wrapper, bare invoke, unclosed tail, and stray tags", () => {
    const raw = [
      "开头",
      '<｜DSML｜calls><｜DSML｜invoke name="a"></｜DSML｜invoke></｜DSML｜calls>',
      "中间",
      '<｜DSML｜invoke name="b"></｜DSML｜invoke>',
      "</｜DSML｜function_calls>",
      "结尾",
      "<｜DSML｜parameter name=\"truncated\">oops",
    ].join("\n\n");

    expect(stripDsmlMarkup(raw)).toBe("开头\n\n中间\n\n结尾");
  });
});

describe("createDsmlStreamFilter", () => {
  function feedChunks(chunks: string[]): string {
    const filter = createDsmlStreamFilter();
    let out = "";
    for (const chunk of chunks) {
      out += filter.push(chunk);
    }
    out += filter.flush();
    return out;
  }

  test("passes normal text and non-DSML angle brackets through immediately", () => {
    const filter = createDsmlStreamFilter();
    expect(filter.push("Hello ")).toBe("Hello ");
    expect(filter.push("a < b ")).toBe("a < b ");
    expect(filter.push("<div>ok</div>")).toBe("<div>ok</div>");
    expect(filter.flush()).toBe("");
  });

  test("suppresses DSML calls block even when opening tag is split char-by-char", () => {
    const text =
      "前文<｜DSML｜function_calls><｜DSML｜invoke name=\"read_file\"><｜DSML｜parameter name=\"path\">a.ts</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜function_calls>后文";
    expect(feedChunks(Array.from(text))).toBe("前文后文");
  });

  test("suppresses bare DSML invoke block split across arbitrary boundaries", () => {
    const chunks = [
      "准备调用 <｜DS",
      "ML｜in",
      'voke name="search_code">',
      '<｜DSML｜parameter name="query">foo</｜DSML｜parameter>',
      "</｜DSML｜inv",
      "oke> 继续回答",
    ];
    expect(feedChunks(chunks)).toBe("准备调用  继续回答");
  });

  test("handles multiple sequential DSML blocks in a single stream", () => {
    const chunks = [
      "A",
      "<|DSML|calls><|DSML|invoke name=\"x\"></|DSML|invoke></|DSML|calls>",
      "B",
      "<｜DSML｜invoke name=\"y\"></｜DSML｜invoke>",
      "C",
    ];
    expect(feedChunks(chunks)).toBe("ABC");
  });

  test("drops stray closing DSML tag without suppressing subsequent text", () => {
    const chunks = ["前", "</｜DS", "ML｜calls>", "后"];
    expect(feedChunks(chunks)).toBe("前后");
  });

  test("flushes incomplete non-DSML prefix and drops incomplete DSML block", () => {
    const nonDsml = createDsmlStreamFilter();
    expect(nonDsml.push("value <")).toBe("value ");
    expect(nonDsml.flush()).toBe("<");

    const dsmlPrefix = createDsmlStreamFilter();
    expect(dsmlPrefix.push("ok <｜DSML｜")).toBe("ok ");
    expect(dsmlPrefix.flush()).toBe("");

    const unclosedBlock = createDsmlStreamFilter();
    expect(
      unclosedBlock.push('ok <｜DSML｜calls><｜DSML｜invoke name="x">partial')
    ).toBe("ok ");
    expect(unclosedBlock.flush()).toBe("");
  });

  test("reset clears buffered suppression state", () => {
    const filter = createDsmlStreamFilter();
    expect(filter.push("<｜DSML｜calls>unfinished")).toBe("");
    filter.reset();
    expect(filter.push("fresh text")).toBe("fresh text");
    expect(filter.flush()).toBe("");
  });
});
