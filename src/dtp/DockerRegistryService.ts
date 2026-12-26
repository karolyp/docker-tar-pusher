import { createHash } from "node:crypto";
import {
  NodeFileSystem,
  NodeHttpClient,
  NodePath,
} from "@effect/platform-node";
import {
  Context,
  Effect,
  FileSystem,
  Layer,
  Path,
  Result,
  Schema,
  Stream,
} from "effect";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientError from "effect/http/HttpClientError";
import * as HttpClientRequest from "effect/http/HttpClientRequest";
import type * as HttpClientResponse from "effect/http/HttpClientResponse";
import { RegistryError } from "../errors/RegistryError.js";
import { UploadError } from "../errors/UploadError.js";
import type {
  Auth,
  ChunkMetaData,
  Headers,
  RegistryManifest,
} from "../types.js";
import {
  ContentTypes,
  DockerTarPusherOptionsSchema,
  RequestHeaders,
} from "../types.js";

export type DockerRegistryServiceConfig = {
  chunkSize: number;
  registryUrl: string;
  sslVerify: boolean;
  auth?: Auth;
};

class RegistryConfig extends Context.Service<
  RegistryConfig,
  DockerRegistryServiceConfig
>()("RegistryConfig") {}

const getChunkUploadHeaders = (start: number, length: number): Headers => ({
  [RequestHeaders.CONTENT_TYPE]: ContentTypes.APPLICATION_OCTET_STREAM,
  [RequestHeaders.CONTENT_LENGTH]: String(length),
  [RequestHeaders.CONTENT_RANGE]: `${start}-${start + length - 1}`,
});

const extractStatusCode = (e: unknown): number | undefined =>
  HttpClientError.isHttpClientError(e) && e.reason._tag === "StatusCodeError"
    ? e.reason.response.status
    : undefined;

const locationOf = (
  response: HttpClientResponse.HttpClientResponse,
): Effect.Effect<string, Error> => {
  const { location } = response.headers;
  return location
    ? Effect.try({
        try: () => new URL(location, response.request.url).toString(),
        catch: () => new Error("Invalid registry upload location"),
      })
    : Effect.fail(new Error("Registry response is missing a Location header"));
};

type Report = (bytesUploaded: number, totalBytes: number) => void;

type ChunkState = {
  bytesRead: number;
  followUploadUrl: string;
  lastChunk: Uint8Array;
};

export class RegistryService extends Context.Service<
  RegistryService,
  {
    readonly upload: (
      cwd: string,
      image: string,
      file: string,
      report?: Report,
    ) => Effect.Effect<ChunkMetaData, RegistryError | UploadError>;
    readonly pushManifest: (
      manifest: RegistryManifest,
      image: string,
      tag: string,
    ) => Effect.Effect<number, RegistryError>;
  }
>()("DockerRegistryService") {
  static readonly layer = Layer.effect(
    RegistryService,
    Effect.gen(function* () {
      const config = yield* RegistryConfig;
      const client = yield* HttpClient.HttpClient;
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;

      const initiateUpload = (
        image: string,
      ): Effect.Effect<string, RegistryError> => {
        const url = `${config.registryUrl}/v2/${image}/blobs/uploads/`;
        return client.post(url).pipe(
          Effect.flatMap((response) => locationOf(response)),
          Effect.mapError(
            (e) =>
              new RegistryError({
                message: `Failed to initiate upload for image: ${image}`,
                cause: e,
                statusCode: extractStatusCode(e),
                context: { url, image, operation: "initiate_upload" },
              }),
          ),
        );
      };

      const resolveInside = (
        cwd: string,
        file: string,
      ): Effect.Effect<string, UploadError> =>
        Effect.gen(function* () {
          const root = yield* fs.realPath(cwd);
          const filePath = yield* fs.realPath(path.join(cwd, file));
          const relativePath = path.relative(root, filePath);
          if (
            relativePath.split(path.sep)[0] === ".." ||
            path.isAbsolute(relativePath)
          ) {
            return yield* Effect.fail(
              new Error(`File resolves outside ${cwd}: ${file}`),
            );
          }
          return filePath;
        }).pipe(
          Effect.mapError(
            (e) =>
              new UploadError({
                message: `Failed to upload file: ${file}`,
                cause: e,
                context: { fileName: file },
              }),
          ),
        );

      const pushFileInChunks = (
        filePath: string,
        uploadUrl: string,
        file: string,
        report?: Report,
      ): Effect.Effect<ChunkMetaData, UploadError> => {
        const failure =
          (
            operation: "chunk" | "finalize",
            bytesUploaded: number,
            totalBytes?: number,
          ) =>
          (cause: unknown) =>
            new UploadError({
              message: `Failed to upload file: ${file}`,
              cause,
              statusCode: extractStatusCode(cause),
              context: {
                fileName: file,
                uploadUrl,
                bytesUploaded,
                totalBytes,
                operation,
              },
            });
        return Effect.gen(function* () {
          const magic = new Uint8Array(2);
          const sha256 = createHash("sha256");
          const stat = yield* fs
            .stat(filePath)
            .pipe(Effect.mapError(failure("chunk", 0)));
          const fileSize = Number(stat.size);
          const fileStream = fs.stream(filePath, {
            chunkSize: config.chunkSize,
          });

          const finalState = yield* fileStream.pipe(
            Stream.result,
            Stream.runFoldEffect(
              (): ChunkState => ({
                bytesRead: 0,
                followUploadUrl: uploadUrl,
                lastChunk: new Uint8Array(0),
              }),
              (state, result) =>
                Effect.gen(function* () {
                  if (Result.isFailure(result)) {
                    return yield* failure(
                      "chunk",
                      state.bytesRead,
                      fileSize,
                    )(result.failure);
                  }
                  const chunk = result.success;
                  const bytesRead = state.bytesRead + chunk.length;
                  if (state.bytesRead < magic.length) {
                    magic.set(
                      chunk.subarray(0, magic.length - state.bytesRead),
                      state.bytesRead,
                    );
                  }
                  sha256.update(chunk);

                  if (bytesRead < fileSize) {
                    const request = HttpClientRequest.patch(
                      state.followUploadUrl,
                    ).pipe(
                      HttpClientRequest.setHeaders(
                        getChunkUploadHeaders(state.bytesRead, chunk.length),
                      ),
                      HttpClientRequest.bodyUint8Array(chunk),
                    );
                    const followUploadUrl = yield* client
                      .execute(request)
                      .pipe(
                        Effect.flatMap(locationOf),
                        Effect.mapError(
                          failure("chunk", state.bytesRead, fileSize),
                        ),
                      );
                    report?.(bytesRead, fileSize);
                    return { ...state, bytesRead, followUploadUrl };
                  }

                  return { ...state, bytesRead, lastChunk: chunk };
                }),
            ),
          );

          const { bytesRead, followUploadUrl, lastChunk } = finalState;
          const digest = `sha256:${sha256.digest("hex")}`;
          const finalUrl = new URL(followUploadUrl);
          finalUrl.searchParams.set("digest", digest);
          const finalRequest = HttpClientRequest.put(finalUrl).pipe(
            HttpClientRequest.setHeaders(
              lastChunk.length > 0
                ? getChunkUploadHeaders(
                    bytesRead - lastChunk.length,
                    lastChunk.length,
                  )
                : {},
            ),
            HttpClientRequest.bodyUint8Array(lastChunk),
          );
          yield* client
            .execute(finalRequest)
            .pipe(
              Effect.mapError(
                failure("finalize", bytesRead - lastChunk.length, fileSize),
              ),
            );
          report?.(bytesRead, fileSize);
          return {
            digest,
            size: bytesRead,
            gzip: magic[0] === 0x1f && magic[1] === 0x8b,
          };
        });
      };

      const upload = (
        cwd: string,
        image: string,
        file: string,
        report?: Report,
      ): Effect.Effect<ChunkMetaData, RegistryError | UploadError> =>
        Effect.gen(function* () {
          const filePath = yield* resolveInside(cwd, file);
          const uploadUrl = yield* initiateUpload(image);
          return yield* pushFileInChunks(filePath, uploadUrl, file, report);
        });

      const pushManifest = (
        manifest: RegistryManifest,
        image: string,
        tag: string,
      ): Effect.Effect<number, RegistryError> => {
        const url = `${config.registryUrl}/v2/${image}/manifests/${tag}`;
        const body = JSON.stringify(manifest);
        const request = HttpClientRequest.put(url).pipe(
          HttpClientRequest.bodyText(body, ContentTypes.APPLICATION_MANIFEST),
        );
        return client.execute(request).pipe(
          Effect.as(Buffer.byteLength(body)),
          Effect.mapError(
            (e) =>
              new RegistryError({
                message: `Failed to push manifest for ${image}:${tag}`,
                cause: e,
                statusCode: extractStatusCode(e),
                context: { url, image, tag, operation: "push_manifest" },
              }),
          ),
        );
      };

      return RegistryService.of({ upload, pushManifest });
    }),
  );
}

const registryLayer = (
  config: DockerRegistryServiceConfig,
): Layer.Layer<RegistryService | FileSystem.FileSystem | Path.Path> => {
  const configLayer = Layer.succeed(RegistryConfig, config);
  const registryOrigin = new URL(config.registryUrl).origin;

  const agentLayer = NodeHttpClient.layerAgentOptions({
    rejectUnauthorized: config.sslVerify,
    requestCert: true,
  });

  const baseHttpLayer = NodeHttpClient.layerNodeHttpNoAgent.pipe(
    Layer.provide(agentLayer),
  );

  const httpLayer = Layer.effect(
    HttpClient.HttpClient,
    Effect.gen(function* () {
      const baseClient = yield* HttpClient.HttpClient;
      const { auth } = config;
      const client = auth
        ? baseClient.pipe(
            HttpClient.mapRequest((request) => {
              if (new URL(request.url).origin !== registryOrigin)
                return request;
              return auth.token !== undefined
                ? HttpClientRequest.bearerToken(request, auth.token)
                : HttpClientRequest.basicAuth(
                    request,
                    auth.username,
                    auth.password,
                  );
            }),
          )
        : baseClient;
      return client.pipe(
        HttpClient.followRedirects(),
        HttpClient.filterStatusOk,
      );
    }),
  ).pipe(Layer.provide(baseHttpLayer));

  return RegistryService.layer.pipe(
    Layer.provide(Layer.merge(httpLayer, configLayer)),
    Layer.provideMerge(Layer.merge(NodeFileSystem.layer, NodePath.layer)),
  );
};

export const makeRegistryServiceLayer = (
  options: Schema.Codec.Encoded<typeof DockerTarPusherOptionsSchema>,
) =>
  Layer.unwrap(
    Schema.decodeUnknownEffect(DockerTarPusherOptionsSchema)(options).pipe(
      Effect.map(registryLayer),
    ),
  );
