import { Effect, FileSystem, Path, Schema } from "effect";
import { extract } from "tar";
import { ManifestError } from "../errors/ManifestError.js";
import {
  ContentTypes,
  type DockerTarPusherOptionsSchema,
  ManifestSchema,
  PushOptionsSchema,
  type RegistryManifest,
} from "../types.js";
import {
  makeRegistryServiceLayer,
  RegistryService,
} from "./DockerRegistryService.js";

export type DockerTarPusherOptions = Schema.Codec.Encoded<
  typeof DockerTarPusherOptionsSchema
>;

export type PushOptions = Schema.Codec.Encoded<typeof PushOptionsSchema>;

const decodeManifest = Schema.decodeUnknownEffect(
  Schema.NonEmptyArray(ManifestSchema),
);

const decodePushOptions = Schema.decodeUnknownEffect(PushOptionsSchema);

const stripRegistryHost = (name: string) => {
  const [first = "", ...rest] = name.split("/");
  const isHost =
    first.includes(".") || first.includes(":") || first === "localhost";
  return rest.length > 0 && isHost ? rest.join("/") : name;
};

const splitRepoTag = (repoTag: string): [string, string] => {
  const separator = repoTag.lastIndexOf(":");
  const [name, tag] =
    separator > repoTag.lastIndexOf("/")
      ? [repoTag.slice(0, separator), repoTag.slice(separator + 1)]
      : [repoTag, "latest"];
  return [stripRegistryHost(name), tag];
};

const readManifest = (cwd: string) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const manifestPath = path.join(cwd, "manifest.json");
    return yield* Effect.gen(function* () {
      const rawManifest = yield* fs.readFileString(manifestPath);
      const parsedManifest = yield* Effect.try(() => JSON.parse(rawManifest));
      return yield* decodeManifest(parsedManifest);
    }).pipe(
      Effect.mapError(
        (cause) =>
          new ManifestError({
            message: `Failed to read manifest from ${cwd}`,
            cause,
            context: { manifestPath, operation: "parse" },
          }),
      ),
    );
  });

export const pushToRegistry = (options: PushOptions) =>
  Effect.gen(function* () {
    const config = yield* decodePushOptions(options);
    const fs = yield* FileSystem.FileSystem;
    const registry = yield* RegistryService;

    const tempDir = yield* fs.makeTempDirectoryScoped({ prefix: "dtp-" });

    yield* Effect.tryPromise({
      try: () => extract({ file: config.tarball, cwd: tempDir }),
      catch: (cause) =>
        new ManifestError({
          message: `Failed to extract tarball: ${config.tarball}`,
          cause,
          context: { operation: "parse" },
        }),
    });

    const entries = yield* readManifest(tempDir);
    if (config.image && entries.length > 1) {
      return yield* new ManifestError({
        message: "An image override requires a single-image archive",
        context: { operation: "validate" },
      });
    }
    const destinations = new Set<string>();
    const uploads = [];
    for (const { repoTags, config: dockerConfig, layers } of entries) {
      const targets = config.image
        ? [[config.image.name, config.image.version] as const]
        : (repoTags ?? []).map(splitRepoTag);
      if (targets.length === 0) {
        return yield* new ManifestError({
          message: `Tarball has no repo tags, pass an image name and version: ${config.tarball}`,
          context: { operation: "validate" },
        });
      }
      const tagsByImage = new Map<string, Set<string>>();
      for (const [image, tag] of targets) {
        tagsByImage.set(image, (tagsByImage.get(image) ?? new Set()).add(tag));
      }

      for (const [image, tags] of tagsByImage) {
        for (const tag of tags) {
          const destination = `${image}:${tag}`;
          if (destinations.has(destination)) {
            return yield* new ManifestError({
              message: `Multiple images target ${destination}`,
              context: { operation: "validate" },
            });
          }
          destinations.add(destination);
        }
        uploads.push({ image, tags, dockerConfig, layers });
      }
    }

    for (const { image, tags, dockerConfig, layers } of uploads) {
      const report =
        (type: "layer" | "config", item: string, index = 0) =>
        (bytesUploaded: number, totalBytes: number) =>
          config.onProgress?.({
            type,
            item,
            current: index + 1,
            total: type === "layer" ? layers.length : 1,
            bytesUploaded,
            totalBytes,
          });

      const layerResults = yield* Effect.forEach(
        layers,
        (layer, index) =>
          registry.upload(tempDir, image, layer, report("layer", layer, index)),
        { concurrency: config.concurrency },
      );
      const configResult = yield* registry.upload(
        tempDir,
        image,
        dockerConfig,
        report("config", dockerConfig),
      );

      const manifest: RegistryManifest = {
        config: {
          size: configResult.size,
          digest: configResult.digest,
          mediaType: ContentTypes.APPLICATION_CONFIG,
        },
        layers: layerResults.map((layer) => ({
          size: layer.size,
          digest: layer.digest,
          mediaType: layer.gzip
            ? ContentTypes.APPLICATION_LAYER_GZIP
            : ContentTypes.APPLICATION_LAYER,
        })),
        schemaVersion: 2,
        mediaType: ContentTypes.APPLICATION_MANIFEST,
      };

      for (const tag of tags) {
        const size = yield* registry.pushManifest(manifest, image, tag);
        yield* Effect.sync(() =>
          config.onProgress?.({
            type: "manifest",
            current: 1,
            total: 1,
            bytesUploaded: size,
            totalBytes: size,
            item: `${image}:${tag}`,
          }),
        );
      }
    }
  }).pipe(Effect.scoped);

export const makeDockerTarPusherLayer = makeRegistryServiceLayer;

export const push = (
  options: DockerTarPusherOptions & PushOptions,
): Promise<void> =>
  Effect.runPromise(
    pushToRegistry(options).pipe(
      Effect.provide(makeDockerTarPusherLayer(options)),
    ),
  );
