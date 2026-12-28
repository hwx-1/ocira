import AdmZip from "adm-zip";
import { describe, expect, it } from "vitest";
import { classifyExternalToolFailure, resolveExecutionFallback } from "../orchestrator/fallback-policy.js";
import { planDocuments } from "./document-intent.js";
import {
  ARTIFACT_FORMATS,
  ARTIFACT_FORMAT_IDS,
  findArtifactFormatByFilename,
  getArtifactFormat,
  stripKnownArtifactExtension
} from "./formats.js";
import { generateDocument } from "./generate.js";

const decoder = new TextDecoder("utf-8");

describe("ArtifactFormatRegistry integrity", () => {
  it("registers all 36 formats with unique IDs and resolves compound extensions first", () => {
    expect(ARTIFACT_FORMAT_IDS.length).toBe(36);
    expect(ARTIFACT_FORMATS.length).toBe(ARTIFACT_FORMAT_IDS.length);
    for (const id of ARTIFACT_FORMAT_IDS) {
      expect(getArtifactFormat(id).id).toBe(id);
    }
    expect(findArtifactFormatByFilename("brand.tokens.json")?.id).toBe("tokens_json");
    expect(findArtifactFormatByFilename("config.json")?.id).toBe("json");
    expect(stripKnownArtifactExtension("design.tokens.json")).toBe("design");
    expect(stripKnownArtifactExtension("cup.glb")).toBe("cup");
  });
});

describe("Office extra formats (RTF, EPUB, HTML, TXT)", () => {
  const sample = {
    title: "架构规范手册",
    sections: [{ heading: "概述", paragraphs: ["支持中文与 <script>alert(1)</script> 安全转义。"], bullets: ["要点一", "要点二"] }]
  };

  it("generates valid RTF with Unicode escapes", async () => {
    const bytes = await generateDocument({ ...sample, format: "rtf" });
    const text = decoder.decode(bytes);
    expect(text.startsWith("{\\rtf1")).toBe(true);
    expect(text).toContain("\\u");
  });

  it("generates valid EPUB 3 archive with uncompressed mimetype first", async () => {
    const bytes = await generateDocument({ ...sample, format: "epub" });
    const zip = new AdmZip(Buffer.from(bytes));
    const entries = zip.getEntries();
    expect(entries[0]?.entryName).toBe("mimetype");
    expect(entries[0]?.header.method).toBe(0);
    expect(zip.readAsText("mimetype")).toBe("application/epub+zip");
    expect(zip.readAsText("META-INF/container.xml")).toContain("OEBPS/content.opf");
    expect(zip.readAsText("OEBPS/content.opf")).toContain("架构规范手册");
  });

  it("generates escaped standalone HTML5 and plain TXT", async () => {
    const html = decoder.decode(await generateDocument({ ...sample, format: "html" }));
    expect(html).toContain("<!DOCTYPE html>");
    expect(html).not.toContain("<script>alert(1)</script>");
    expect(html).toContain("&lt;script&gt;");

    const txt = decoder.decode(await generateDocument({ ...sample, format: "txt" }));
    expect(txt).toContain("架构规范手册");
    expect(txt).toContain("- 要点一");
  });
});

describe("Structured data & spreadsheet formats (CSV, TSV, JSON, YAML, XML, TOML, SQL)", () => {
  const tables = [{
    name: "users",
    headers: ["Name", "Score", "Note"],
    rows: [["Alice", "98", "=SUM(A1:A2)"], ["Bob", "85", "OK"]]
  }];

  it("generates CSV with UTF-8 BOM and formula neutralization, plus TSV", async () => {
    const csvBytes = await generateDocument({ format: "csv", title: "Scores", sections: [], tables });
    expect(Array.from(csvBytes.slice(0, 3))).toEqual([0xef, 0xbb, 0xbf]);
    const csv = decoder.decode(csvBytes.slice(3));
    expect(csv).toContain("'=SUM(A1:A2)");

    const tsv = decoder.decode(await generateDocument({ format: "tsv", title: "Scores", sections: [], tables }));
    expect(tsv).toContain("Name\tScore\tNote");
  });

  it("generates valid JSON, YAML, XML, TOML, and SQL", async () => {
    const json = JSON.parse(decoder.decode(await generateDocument({ format: "json", title: "Scores", sections: [], tables })));
    expect(json.title).toBe("Scores");
    expect(json.tables[0].rows).toHaveLength(2);

    const yaml = decoder.decode(await generateDocument({ format: "yaml", title: "Scores", sections: [], tables }));
    expect(yaml).toContain("title:");
    expect(yaml).toContain("Alice");

    const xml = decoder.decode(await generateDocument({ format: "xml", title: "Scores", sections: [], tables }));
    expect(xml).toContain('<?xml version="1.0"');
    expect(xml).toContain("<document");

    const toml = decoder.decode(await generateDocument({
      format: "toml",
      title: "AppConfig",
      sections: [{ heading: "server", paragraphs: ["host = localhost", "port = 8080"] }]
    }));
    expect(toml).toContain('title = "AppConfig"');

    const sql = decoder.decode(await generateDocument({ format: "sql", title: "Scores", sections: [], tables }));
    expect(sql).toContain("CREATE TABLE");
    expect(sql).toContain("INSERT INTO");
  });
});

describe("2D Design, Figma Interchange & Diagrams (SVG, tokens.json, Draw.io, Excalidraw, Mermaid, PlantUML, DOT, FreeMind, XMind)", () => {
  const diagram = {
    nodes: [
      { id: "web", label: "Web Client", x: 40, y: 80 },
      { id: "api", label: "API Gateway", x: 260, y: 80 },
      { id: "db", label: "PostgreSQL", x: 480, y: 80 }
    ],
    edges: [
      { from: "web", to: "api", label: "HTTPS" },
      { from: "api", to: "db", label: "SQL" }
    ]
  };
  const mindmap = {
    text: "产品规划",
    children: [
      { text: "Q1 目标", children: [{ text: "多格式支持" }] },
      { text: "Q2 目标", children: [{ text: "性能优化" }] }
    ]
  };

  it("sanitizes SVG scripts/handlers and generates structured SVG + W3C Design Tokens", async () => {
    const unsafeSvg = '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><script>evil()</script><rect width="100" height="100" fill="#2563eb"/></svg>';
    const cleanSvg = decoder.decode(await generateDocument({ format: "svg", title: "Badge", sections: [], rawContent: unsafeSvg }));
    expect(cleanSvg).toContain("<rect");
    expect(cleanSvg).not.toContain("<script");
    expect(cleanSvg).not.toContain("onload=");

    const diagramSvg = decoder.decode(await generateDocument({ format: "svg", title: "Arch", sections: [], diagram }));
    expect(diagramSvg).toContain("<svg");
    expect(diagramSvg).toContain("API Gateway");

    const tokens = JSON.parse(decoder.decode(await generateDocument({
      format: "tokens_json",
      title: "Brand Tokens",
      sections: [{ heading: "Color", paragraphs: ["primary: #2563eb", "radius: 8px"] }]
    })));
    expect(JSON.stringify(tokens)).toContain("$value");
    expect(JSON.stringify(tokens)).toContain("#2563eb");
  });

  it("generates Draw.io, Excalidraw, Mermaid, PlantUML, Graphviz, FreeMind, and XMind", async () => {
    const drawio = decoder.decode(await generateDocument({ format: "drawio", title: "Arch", sections: [], diagram }));
    expect(drawio).toContain("<mxfile");
    expect(drawio).toContain("mxGraphModel");

    const excalidraw = JSON.parse(decoder.decode(await generateDocument({ format: "excalidraw", title: "Arch", sections: [], diagram })));
    expect(excalidraw.type).toBe("excalidraw");
    expect(excalidraw.version).toBe(2);
    expect(excalidraw.elements.length).toBeGreaterThan(0);

    const mmd = decoder.decode(await generateDocument({ format: "mmd", title: "Arch", sections: [], diagram }));
    expect(mmd).toContain("flowchart");
    expect(mmd).toContain("-->");

    const puml = decoder.decode(await generateDocument({ format: "puml", title: "Arch", sections: [], diagram }));
    expect(puml).toContain("@startuml");
    expect(puml).toContain("@enduml");

    const dot = decoder.decode(await generateDocument({ format: "dot", title: "Arch", sections: [], diagram }));
    expect(dot).toContain("digraph");

    const mm = decoder.decode(await generateDocument({ format: "mm", title: "Plan", sections: [], mindmap }));
    expect(mm).toContain("<map version=");
    expect(mm).toContain("多格式支持");

    const xmindBytes = await generateDocument({ format: "xmind", title: "Plan", sections: [], mindmap });
    const xmindZip = new AdmZip(Buffer.from(xmindBytes));
    const contentJson = JSON.parse(xmindZip.readAsText("content.json"));
    expect(contentJson[0].rootTopic.title).toBe("产品规划");
    expect(xmindZip.readAsText("manifest.json")).toContain("content.json");
  });
});

describe("3D Models & 2D CAD (GLB, glTF, OBJ, STL, OpenSCAD, DXF)", () => {
  const scene3d = {
    parts: [
      { name: "base", shape: "box" as const, size: [4, 0.5, 4] as [number, number, number], position: [0, 0.25, 0] as [number, number, number], color: "#334155" },
      { name: "pillar", shape: "cylinder" as const, radius: 0.6, height: 2.5, segments: 16, position: [0, 1.75, 0] as [number, number, number], color: "#2563eb", metallic: 0.4, roughness: 0.3 },
      { name: "orb", shape: "sphere" as const, radius: 0.7, segments: 12, position: [0, 3.6, 0] as [number, number, number], color: "#f59e0b" },
      { name: "cap", shape: "cone" as const, radius: 0.4, height: 0.6, position: [1.2, 0.8, 0] as [number, number, number] },
      { name: "ring", shape: "torus" as const, radius: 0.8, tubeRadius: 0.15, segments: 12, position: [-1.2, 1, 0] as [number, number, number] },
      { name: "floor", shape: "plane" as const, size: [6, 6] as [number, number], position: [0, 0, 0] as [number, number, number] },
      {
        name: "prism",
        shape: "mesh" as const,
        vertices: [[0, 0, 0], [1, 0, 0], [0, 1, 0], [0, 0, 1]] as [number, number, number][],
        faces: [[0, 1, 2], [0, 2, 3], [0, 3, 1], [1, 3, 2]] as [number, number, number][]
      }
    ]
  };

  it("generates spec-compliant binary GLB 2.0 and embedded glTF", async () => {
    const glb = await generateDocument({ format: "glb", title: "Trophy", sections: [], scene3d });
    const view = new DataView(glb.buffer, glb.byteOffset, glb.byteLength);
    expect(view.getUint32(0, true)).toBe(0x46546c67); // "glTF"
    expect(view.getUint32(4, true)).toBe(2); // version 2
    expect(view.getUint32(8, true)).toBe(glb.byteLength);
    expect(glb.byteLength % 4).toBe(0);
    const jsonChunkLen = view.getUint32(12, true);
    expect(view.getUint32(16, true)).toBe(0x4e4f534a); // "JSON"
    const gltfMeta = JSON.parse(decoder.decode(glb.slice(20, 20 + jsonChunkLen)).trim());
    expect(gltfMeta.asset.version).toBe("2.0");
    expect(gltfMeta.meshes).toHaveLength(7);
    expect(gltfMeta.materials).toHaveLength(7);

    const gltf = JSON.parse(decoder.decode(await generateDocument({ format: "gltf", title: "Trophy", sections: [], scene3d })));
    expect(gltf.asset.version).toBe("2.0");
    expect(gltf.buffers[0].uri).toMatch(/^data:application\/octet-stream;base64,/);
  });

  it("generates valid Wavefront OBJ, IEEE-754 binary STL, OpenSCAD, and AutoCAD DXF", async () => {
    const obj = decoder.decode(await generateDocument({ format: "obj", title: "Trophy", sections: [], scene3d }));
    expect(obj).toContain("o base");
    expect(obj).toContain("v ");
    expect(obj).toContain("f ");

    const stl = await generateDocument({ format: "stl", title: "Trophy", sections: [], scene3d });
    const stlView = new DataView(stl.buffer, stl.byteOffset, stl.byteLength);
    const triCount = stlView.getUint32(80, true);
    expect(triCount).toBeGreaterThan(100);
    expect(stl.byteLength).toBe(84 + triCount * 50);

    const scad = decoder.decode(await generateDocument({ format: "scad", title: "Trophy", sections: [], scene3d }));
    expect(scad).toContain("cube(");
    expect(scad).toContain("cylinder(");
    expect(scad).toContain("sphere(");

    const dxf = decoder.decode(await generateDocument({
      format: "dxf",
      title: "Floorplan",
      sections: [],
      cad2d: {
        entities: [
          { type: "rect", x1: 0, y1: 0, width: 100, height: 60, layer: "WALLS" },
          { type: "circle", cx: 50, cy: 30, radius: 12, layer: "FURNITURE" },
          { type: "line", x1: 0, y1: 30, x2: 100, y2: 30 },
          { type: "text", x1: 10, y1: 10, text: "Living Room", textHeight: 5 }
        ]
      }
    }));
    expect(dxf).toContain("HEADER");
    expect(dxf).toContain("ENTITIES");
    expect(dxf).toContain("CIRCLE");
    expect(dxf).toContain("EOF");
  });
});

describe("Schedule, Contacts, Subtitles & ZIP Bundles (ICS, VCF, SRT, VTT, ZIP)", () => {
  it("generates valid ICS, VCF, SRT, VTT, and ZIP bundles", async () => {
    const ics = decoder.decode(await generateDocument({
      format: "ics",
      title: "Release Kickoff",
      sections: [],
      events: [{ summary: "版本评审会", start: "2026-05-01T10:00:00Z", end: "2026-05-01T11:00:00Z", location: "Room 301" }]
    }));
    expect(ics).toContain("BEGIN:VCALENDAR");
    expect(ics).toContain("BEGIN:VEVENT");
    expect(ics).toContain("版本评审会");

    const vcf = decoder.decode(await generateDocument({
      format: "vcf",
      title: "Contact",
      sections: [],
      contacts: [{ name: "张三", org: "Ocira", email: "zhangsan@example.com", phone: "+86-13800000000" }]
    }));
    expect(vcf).toContain("BEGIN:VCARD");
    expect(vcf).toContain("FN:张三");

    const subtitles = [
      { start: "00:00:01,000", end: "00:00:04,500", text: "欢迎使用多格式引擎" },
      { start: "00:00:05,000", end: "00:00:08,000", text: "支持 36 种标准文件" }
    ];
    const srt = decoder.decode(await generateDocument({ format: "srt", title: "Demo", sections: [], subtitles }));
    expect(srt).toContain("00:00:01,000 --> 00:00:04,500");

    const vtt = decoder.decode(await generateDocument({ format: "vtt", title: "Demo", sections: [], subtitles }));
    expect(vtt.startsWith("WEBVTT")).toBe(true);
    expect(vtt).toContain("00:00:01.000 --> 00:00:04.500");

    const zipBytes = await generateDocument({
      format: "zip",
      title: "Figma Kit",
      sections: [],
      files: [
        { name: "icon.svg", content: "<svg xmlns='http://www.w3.org/2000/svg'/>" },
        { name: "design.tokens.json", content: '{"color":{"primary":{"$value":"#2563eb"}}}' }
      ]
    });
    const zip = new AdmZip(Buffer.from(zipBytes));
    expect(zip.readAsText("icon.svg")).toContain("<svg");
    expect(zip.readAsText("design.tokens.json")).toContain("#2563eb");
  });
});

describe("Intent planner & proprietary interchange fallback across all new formats", () => {
  it.each([
    ["帮我生成一个咖啡杯的 3D 模型", ["glb"]],
    ["导出一个 STL 3D 打印文件", ["stl"]],
    ["生成一个 OBJ 三维模型", ["obj"]],
    ["生成一个 OpenSCAD 参数化 3D 文件", ["scad"]],
    ["画一张建筑平面图 DXF", ["dxf"]],
    ["画一张系统架构 Draw.io 图", ["drawio"]],
    ["生成一个 Excalidraw 白板流程图", ["excalidraw"]],
    ["帮我画一份产品路线图思维导图", ["xmind"]],
    ["导出一个 FreeMind 思维导图 .mm", ["mm"]],
    ["生成一个矢量 SVG 图标", ["svg"]],
    ["生成 Figma 设计令牌 tokens.json", ["tokens_json"]],
    ["把这些章节制作成 EPUB 电子书", ["epub"]],
    ["导出一个 RTF 富文本文档", ["rtf"]],
    ["生成一个独立的网页原型 HTML", ["html"]],
    ["把会议时间导出为日程 ICS 文件", ["ics"]],
    ["生成一张电子名片 VCF", ["vcf"]],
    ["帮我生成视频字幕 SRT 文件", ["srt"]],
    ["导出 WebVTT 字幕文件", ["vtt"]],
    ["把这些文件打包成一个 ZIP 压缩包", ["zip"]],
    ["帮我导出一个 .fig 设计文件", ["svg", "tokens_json", "html"]],
    ["导出一个 .sketch 设计文件", ["svg", "tokens_json"]],
    ["生成一个 .blend 3D 模型文件", ["glb", "obj"]],
    ["帮我导出一个 .dwg CAD 图纸", ["dxf", "scad"]]
  ] as const)("plans appropriate formats for: %s", (prompt, expectedFormats) => {
    expect(planDocuments(prompt)?.formats).toEqual(expectedFormats);
  });

  it("includes open-standard interchange formats in fallback guidance when Figma or Blender MCP hits quota/unavailable", () => {
    const figmaFail = classifyExternalToolFailure(
      "mcp_figma_create_frame",
      { error: "429 quota exceeded" },
      "用 Figma 生成登录页设计稿"
    );
    const figmaFallback = resolveExecutionFallback(figmaFail!, {
      canUseComputer: false,
      canCreateDocument: true,
      canWriteWorkspace: true,
      canAskUser: true
    });
    expect(figmaFallback?.strategy).toBe("local_deliverable");
    expect(figmaFallback?.modelGuidance).toContain(".svg");
    expect(figmaFallback?.modelGuidance).toContain(".tokens.json");

    const blenderFail = classifyExternalToolFailure(
      "mcp_blender_render",
      { error: "503 service unavailable" },
      "用 Blender 生成产品模型"
    );
    const blenderFallback = resolveExecutionFallback(blenderFail!, {
      canUseComputer: false,
      canCreateDocument: true,
      canWriteWorkspace: true,
      canAskUser: true
    });
    expect(blenderFallback?.strategy).toBe("local_deliverable");
    expect(blenderFallback?.modelGuidance).toContain(".glb");
    expect(blenderFallback?.modelGuidance).toContain(".obj");
  });
});
