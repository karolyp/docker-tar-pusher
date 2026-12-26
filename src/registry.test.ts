import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gzipSync } from "node:zlib";
import { Effect } from "effect";
import { create } from "tar";
import { afterEach, beforeEach, describe, expect, test } from "vitest";
import {
  makeDockerTarPusherLayer,
  type ProgressEvent,
  type PushOptions,
  push as pushAsync,
  pushToRegistry,
} from "./index";

type Recorded = {
  method: string;
  url: URL;
  headers: IncomingMessage["headers"];
  body: Buffer;
};
type Reply = { status: number; location?: string };
type Handler = (request: Recorded) => Reply | undefined;

let server: Server;
let registryUrl: string;
let requests: Recorded[];
let override: Handler;

const defaultReply = ({ method }: Recorded): Reply => {
  if (method === "POST") return { status: 202, location: "/upload/1" };
  if (method === "PATCH") return { status: 202, location: "/upload/1?next=1" };
  return { status: 201 };
};

beforeEach(async () => {
  requests = [];
  override = () => undefined;
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const recorded: Recorded = {
        method: req.method ?? "",
        url: new URL(req.url ?? "/", "http://localhost"),
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      requests.push(recorded);
      const reply = override(recorded) ?? defaultReply(recorded);
      res.writeHead(
        reply.status,
        reply.location ? { Location: reply.location } : {},
      );
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, resolve));
  registryUrl = `http://localhost:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  await new Promise((resolve) => server.close(resolve));
});

const buildTarball = async (
  repoTags: string[] | null = ["localhost:5000/app:1.0"],
  layers = ["layer.tar"],
  symlinks: Record<string, string> = {},
  secondTags?: string[],
) => {
  const dir = mkdtempSync(join(tmpdir(), "dtp-registry-test-"));
  writeFileSync(join(dir, "config.json"), "0123456789");
  writeFileSync(join(dir, "layer.tar"), "abcdefghij");
  writeFileSync(join(dir, "compressed"), gzipSync("layer"));
  for (const [name, target] of Object.entries(symlinks)) {
    symlinkSync(target, join(dir, name));
  }
  writeFileSync(
    join(dir, "manifest.json"),
    JSON.stringify([
      { Config: "config.json", RepoTags: repoTags, Layers: layers },
      ...(secondTags
        ? [
            {
              Config: "config.json",
              RepoTags: secondTags,
              Layers: ["compressed"],
            },
          ]
        : []),
    ]),
  );
  const file = join(dir, "image.tar");
  await create({ file, cwd: dir }, [
    "manifest.json",
    "config.json",
    "layer.tar",
    "compressed",
    ...Object.keys(symlinks),
  ]);
  return file;
};

type Options = Partial<
  Parameters<typeof makeDockerTarPusherLayer>[0] & PushOptions
>;

const program = (tarball: string, options: Options = {}) => {
  const all = { tarball, registryUrl, chunkSize: 4, ...options };
  return pushToRegistry(all).pipe(
    Effect.provide(makeDockerTarPusherLayer(all)),
  );
};

const push = (tarball: string, options?: Options) =>
  Effect.runPromise(program(tarball, options));

const fail = (tarball: string, options?: Options) =>
  Effect.runPromise(Effect.flip(program(tarball, options)));

describe("successful push", () => {
  test("publishes each entry with its own layer encoding across one-byte chunks", async () => {
    await push(await buildTarball(["one:a"], undefined, {}, ["two:b"]), {
      chunkSize: 1,
    });
    const manifests = requests.filter((r) =>
      r.url.pathname.includes("/manifests/"),
    );
    expect(
      manifests.map((r) => [
        r.url.pathname,
        JSON.parse(r.body.toString()).layers[0].mediaType,
      ]),
    ).toEqual([
      ["/v2/one/manifests/a", "application/vnd.docker.image.rootfs.diff.tar"],
      [
        "/v2/two/manifests/b",
        "application/vnd.docker.image.rootfs.diff.tar.gzip",
      ],
    ]);
  });

  test("rejects ambiguous or missing destinations before uploading any entry", async () => {
    for (const tags of [[], ["localhost:5000/one:a"]]) {
      expect(
        await fail(await buildTarball(["one:a"], undefined, {}, tags)),
      ).toMatchObject({ _tag: "ManifestError" });
    }
    expect(
      await fail(await buildTarball(["one:a"], undefined, {}, ["two:b"]), {
        image: { name: "custom", version: "1" },
      }),
    ).toMatchObject({ _tag: "ManifestError" });
    expect(requests).toHaveLength(0);
  });

  test("handles null RepoTags from docker save by ID", async () => {
    const file = await buildTarball(null);
    expect(await fail(file)).toMatchObject({
      _tag: "ManifestError",
      context: { operation: "validate" },
    });
    await push(file, { image: { name: "custom", version: "1" } });
    expect(requests.at(-1)?.url.pathname).toBe("/v2/custom/manifests/1");
  });

  test("uploads chunks, finalizes with an encoded digest and pushes the manifest", async () => {
    await push(await buildTarball());

    const patches = requests.filter((r) => r.method === "PATCH");
    const finals = requests.filter(
      (r) => r.method === "PUT" && r.url.searchParams.has("digest"),
    );
    const manifest = requests.find((r) =>
      r.url.pathname.includes("/manifests/"),
    );

    expect(patches.length).toBeGreaterThan(0);
    expect(finals).toHaveLength(2);
    for (const final of finals) {
      expect(final.url.searchParams.get("digest")).toMatch(
        /^sha256:[0-9a-f]{64}$/,
      );
      expect(final.url.search).toContain("digest=sha256%3A");
    }
    expect(manifest?.url.pathname).toBe("/v2/app/manifests/1.0");
    expect(manifest?.headers["content-type"]).toBe(
      "application/vnd.docker.distribution.manifest.v2+json",
    );
  });

  test("strips the registry host from repo tags", async () => {
    await push(await buildTarball(["registry.example.com/team/app:2.0"]));

    const manifest = requests.find((r) =>
      r.url.pathname.includes("/manifests/"),
    );
    expect(manifest?.url.pathname).toBe("/v2/team/app/manifests/2.0");
  });

  test("uploads blobs once per image and pushes every tag", async () => {
    await push(await buildTarball(["app:1", "app:2", "other:1"]));

    const manifests = requests
      .filter((r) => r.url.pathname.includes("/manifests/"))
      .map((r) => r.url.pathname);
    const initiated = requests.filter((r) => r.method === "POST");

    expect(manifests.sort()).toEqual([
      "/v2/app/manifests/1",
      "/v2/app/manifests/2",
      "/v2/other/manifests/1",
    ]);
    expect(initiated).toHaveLength(4);
  });

  test("an image override pushes once and works without repo tags", async () => {
    await push(await buildTarball(["a:1", "b:2"]), {
      image: { name: "custom", version: "1" },
    });
    const empty = await buildTarball([]);
    await push(empty, { image: { name: "custom", version: "2" } });

    const manifests = requests
      .filter((r) => r.url.pathname.includes("/manifests/"))
      .map((r) => r.url.pathname);
    expect(manifests).toEqual([
      "/v2/custom/manifests/1",
      "/v2/custom/manifests/2",
    ]);
  });

  test("tags untagged repo tags as latest", async () => {
    await push(await buildTarball(["app"]));

    const manifest = requests.find((r) =>
      r.url.pathname.includes("/manifests/"),
    );
    expect(manifest?.url.pathname).toBe("/v2/app/manifests/latest");
  });

  test("uses the image override instead of the repo tag", async () => {
    await push(await buildTarball(), {
      image: { name: "custom", version: "9.9" },
    });

    const manifest = requests.find((r) =>
      r.url.pathname.includes("/manifests/"),
    );
    expect(manifest?.url.pathname).toBe("/v2/custom/manifests/9.9");
  });

  test("sends basic auth when configured", async () => {
    await push(await buildTarball(), {
      auth: { username: "u", password: "p" },
    });

    const expected = `Basic ${Buffer.from("u:p").toString("base64")}`;
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.headers.authorization).toBe(expected);
    }
  });

  test("sends a supplied bearer token on every registry request", async () => {
    const token = "header.payload.signature";
    await pushAsync({
      registryUrl,
      tarball: await buildTarball(),
      auth: { token },
    });
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.headers.authorization).toBe(`Bearer ${token}`);
    }
  });

  test("strips bearer credentials on cross-origin redirects", async () => {
    const otherOrigin = registryUrl.replace("localhost", "127.0.0.1");
    override = ({ method, url }) =>
      method === "POST" && url.pathname === "/v2/app/blobs/uploads/"
        ? { status: 307, location: `${otherOrigin}/redirected/` }
        : undefined;
    await push(await buildTarball(), { auth: { token: "scoped" } });
    const redirected = requests.filter(
      (r) => r.url.pathname === "/redirected/",
    );
    expect(redirected.length).toBeGreaterThan(0);
    for (const request of redirected)
      expect(request.headers.authorization).toBeUndefined();
  });

  test.each([
    { auth: { username: "u", password: "p" } },
    { auth: { token: "scoped" } },
  ])(
    "does not send auth to an upload location on another origin ($#)",
    async ({ auth }) => {
      const otherOrigin = registryUrl.replace("localhost", "127.0.0.1");
      override = ({ method }) =>
        method === "POST"
          ? { status: 202, location: `${otherOrigin}/upload/1` }
          : undefined;

      await push(await buildTarball(), {
        auth,
      });

      const uploads = requests.filter((r) => r.url.pathname === "/upload/1");
      const registry = requests.filter((r) =>
        r.url.pathname.startsWith("/v2/"),
      );
      expect(uploads.length).toBeGreaterThan(0);
      expect(uploads.every((r) => r.headers.authorization === undefined)).toBe(
        true,
      );
      expect(registry.every((r) => r.headers.authorization)).toBe(true);
    },
  );

  test("does not send auth by default", async () => {
    await push(await buildTarball());

    expect(requests.every((r) => r.headers.authorization === undefined)).toBe(
      true,
    );
  });

  test("reports progress for layers, config and manifest", async () => {
    const events: ProgressEvent[] = [];
    await push(await buildTarball(), { onProgress: (e) => events.push(e) });

    for (const type of ["layer", "config"]) {
      expect(
        events
          .filter((e) => e.type === type)
          .map((e) => [e.bytesUploaded, e.totalBytes]),
      ).toEqual([
        [4, 10],
        [8, 10],
        [10, 10],
      ]);
    }
    const size = requests.find((r) => r.url.pathname.includes("/manifests/"))
      ?.body.length;
    expect(size).toBeGreaterThan(0);
    expect(events.at(-1)).toMatchObject({
      type: "manifest",
      item: "app:1.0",
      bytesUploaded: size,
      totalBytes: size,
    });
  });

  test.each([
    [undefined, 4],
    [1, 1],
    [2, 2],
  ] as const)(
    "limits simultaneous uploads with concurrency %s",
    async (concurrency, expected) => {
      const tarball = await buildTarball(undefined, Array(6).fill("layer.tar"));
      await pushAsync({
        tarball,
        registryUrl,
        ...(concurrency ? { concurrency } : {}),
      });
      let active = 0;
      let peak = 0;
      for (const { method, url } of requests) {
        if (method === "POST") peak = Math.max(peak, ++active);
        if (method === "PUT" && url.searchParams.has("digest")) active--;
      }
      expect(active).toBe(0);
      expect(peak).toBe(expected);
    },
  );

  test("Promise API rejects failed chunks without reporting their bytes", async () => {
    const events: ProgressEvent[] = [];
    override = ({ method, headers }) =>
      method === "PATCH" && headers["content-range"] === "4-7"
        ? { status: 500 }
        : undefined;
    await expect(
      pushAsync({
        tarball: await buildTarball(),
        registryUrl,
        chunkSize: 4,
        onProgress: (e) => events.push(e),
      }),
    ).rejects.toMatchObject({
      _tag: "UploadError",
      context: { bytesUploaded: 4, totalBytes: 10, operation: "chunk" },
    });
    expect(events.map((e) => e.bytesUploaded)).toEqual([4]);
  });

  test("follows redirects", async () => {
    override = ({ method, url }) =>
      method === "POST" && url.pathname === "/v2/app/blobs/uploads/"
        ? { status: 307, location: "/redirected/" }
        : method === "POST"
          ? { status: 202, location: "/upload/1" }
          : undefined;

    await push(await buildTarball());

    expect(requests.some((r) => r.url.pathname === "/redirected/")).toBe(true);
  });
});

describe("chunk ranges", () => {
  test("Content-Range end is inclusive", async () => {
    await push(await buildTarball(["app:1"]));

    const ranges = requests
      .filter((r) => r.method === "PATCH")
      .map((r) => r.headers["content-range"]);
    expect(ranges).toContain("0-3");
    expect(ranges).toContain("4-7");

    const finals = requests.filter(
      (r) => r.method === "PUT" && r.url.searchParams.has("digest"),
    );
    expect(finals.map((r) => r.headers["content-range"])).toContain("8-9");
  });
});

describe("failures", () => {
  test("initiate upload failure keeps the status code", async () => {
    override = ({ method }) =>
      method === "POST" ? { status: 401 } : undefined;

    const error = await fail(await buildTarball());

    expect(error).toMatchObject({
      _tag: "RegistryError",
      statusCode: 401,
      context: { operation: "initiate_upload" },
    });
  });

  test("a response without a Location header fails", async () => {
    override = ({ method }) =>
      method === "POST" ? { status: 202 } : undefined;

    const error = await fail(await buildTarball());

    expect(error).toMatchObject({ _tag: "RegistryError" });
    expect(String((error as { cause: unknown }).cause)).toContain("Location");
  });

  test("chunk upload failure keeps status code and progress", async () => {
    override = ({ method }) =>
      method === "PATCH" ? { status: 500 } : undefined;

    const error = await fail(await buildTarball());

    expect(error).toMatchObject({
      _tag: "UploadError",
      statusCode: 500,
      context: { operation: "chunk", bytesUploaded: 0, totalBytes: 10 },
    });
    expect((error as { cause: unknown }).cause).toBeDefined();
  });

  test("final PUT failure reports the finalize operation", async () => {
    override = ({ method, url }) =>
      method === "PUT" && url.searchParams.has("digest")
        ? { status: 400 }
        : undefined;

    const error = await fail(await buildTarball());

    expect(error).toMatchObject({
      _tag: "UploadError",
      statusCode: 400,
      context: { operation: "finalize", bytesUploaded: 8, totalBytes: 10 },
    });
  });

  test("manifest push failure keeps the status code", async () => {
    override = ({ url }) =>
      url.pathname.includes("/manifests/") ? { status: 400 } : undefined;

    const error = await fail(await buildTarball());

    expect(error).toMatchObject({
      _tag: "RegistryError",
      statusCode: 400,
      context: { operation: "push_manifest", tag: "1.0" },
    });
  });

  test("a tarball without repo tags and no image override fails", async () => {
    const error = await fail(await buildTarball([]));

    expect(error).toMatchObject({
      _tag: "ManifestError",
      context: { operation: "validate" },
    });
    expect(requests).toHaveLength(0);
  });

  test("files outside the tarball are not uploaded", async () => {
    const secret = join(mkdtempSync(join(tmpdir(), "dtp-secret-")), "secret");
    writeFileSync(secret, "secret");
    const traversal = await buildTarball(undefined, [
      "../".repeat(30) + secret.slice(1),
    ]);
    const outside = await fail(traversal);
    expect(outside).toMatchObject({ _tag: "UploadError" });
    expect(String((outside as { cause: unknown }).cause)).toContain(
      "resolves outside",
    );
    expect(requests).toHaveLength(0);
  });

  test("an external symlink cannot initiate an upload", async () => {
    const secret = join(mkdtempSync(join(tmpdir(), "dtp-secret-")), "secret");
    writeFileSync(secret, "secret");
    const tarball = await buildTarball(undefined, ["link.tar"], {
      "link.tar": secret,
    });
    const error = await fail(tarball);
    expect(error).toMatchObject({
      _tag: "UploadError",
      context: { fileName: "link.tar" },
    });
    expect(String((error as { cause: unknown }).cause)).toMatch(
      /NotFound|resolves outside/,
    );
    expect(requests).toHaveLength(0);
  });

  test("a missing tarball fails with ManifestError and keeps the cause", async () => {
    const error = await fail(join(tmpdir(), "does-not-exist.tar"));

    expect(error).toMatchObject({ _tag: "ManifestError" });
    expect((error as { cause: unknown }).cause).toBeDefined();
  });
});
