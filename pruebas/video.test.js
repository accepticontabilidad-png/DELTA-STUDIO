import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import * as video from "../server/video.js";

test("momentos: el segundo 0 y repartidos, sin pasarse del final", () => {
  assert.deepEqual(video.momentos(0), [0]);
  assert.equal(video.momentos(3).length, 2);
  assert.equal(video.momentos(8).length, 4);
  const m = video.momentos(52);
  assert.equal(m.length, 6);
  assert.equal(m[0], 0.05);
  assert.ok(m.every((t) => t < 52));
});

const hay = spawnSync("ffmpeg", ["-version"]).status === 0;
test("abre un video HEVC vertical con ffmpeg: cuadros JPG y audio MP3", { skip: !hay && "sin ffmpeg" }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "delta-vid-"));
  const ruta = path.join(dir, "v.mp4");
  const r = spawnSync("ffmpeg", ["-v", "error", "-y", "-f", "lavfi", "-i", "testsrc2=size=360x640:rate=15:duration=6", "-f", "lavfi", "-i", "sine=duration=6",
    "-c:v", "libx265", "-tag:v", "hvc1", "-x265-params", "log-level=none", "-c:a", "aac", "-shortest", ruta]);
  if (r.status !== 0) return; // este ffmpeg no trae HEVC: no hay nada que probar
  const v = await video.abrirVideo(ruta, { cuadros: true, audio: true });
  assert.equal(v.duracion, 6);
  assert.equal(v.cuadros.length, 4);
  const jpg = Buffer.from(v.cuadros[0].split(",")[1], "base64");
  assert.equal(jpg[0], 0xff); assert.equal(jpg[1], 0xd8);
  assert.ok(v.mp3?.length > 800);
  const solo = await video.abrirVideo(ruta, { cuadros: false, audio: true });
  assert.equal(solo.cuadros.length, 0);
  fs.writeFileSync(path.join(dir, "x.mp4"), "no soy video");
  await assert.rejects(video.abrirVideo(path.join(dir, "x.mp4")), /imagen/);
  fs.rmSync(dir, { recursive: true, force: true });
});
