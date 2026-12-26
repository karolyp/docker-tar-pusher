# docker-tar-pusher

[![build](https://github.com/karolyp/docker-tar-pusher/actions/workflows/node.js.yml/badge.svg)](https://github.com/karolyp/docker-tar-pusher/actions/workflows/node.js.yml)

With this library you can push tar Docker images directly to a Docker registry without the need of having them loaded
into the Docker Engine, re-tagging and pushing.

The library uses [chunked upload](https://docs.docker.com/registry/spec/api/#pushing-an-image) to push the layers.

Supports HTTP Basic authentication and caller-supplied bearer tokens.

## How to use

The library is built on [Effect](https://effect.website) and is ESM only.

For a single upload, call `push` with the registry and tarball options together. It returns a `Promise<void>`.

```typescript
import { push } from 'docker-tar-pusher';

await push({
  registryUrl: 'http://localhost:5000',
  tarball: './image.tar.gz',
  concurrency: 4
});
```

To push with a scoped [registry bearer token](https://docs.docker.com/reference/api/registry/auth/), pass the raw token without the `Bearer ` prefix. Use HTTPS and a token scoped to the target repository. The caller obtains the token and replaces it when it expires.

```typescript
const token = process.env.REGISTRY_TOKEN;
if (!token) throw new Error('Missing REGISTRY_TOKEN');

await push({
  registryUrl: 'https://registry.example.com',
  tarball: './image.tar.gz',
  image: { name: 'internal/nginx', version: '1.0' },
  auth: { token }
});
```

Credentials are sent only to the configured registry origin. Cross-origin upload locations and redirects receive no registry credentials.

To compose uploads in Effect, create a layer with the registry options and provide it to `pushToRegistry`.

Layer options (`makeDockerTarPusherLayer`):

- registryUrl: HTTP or HTTPS address of the registry without credentials, query, or fragment
- chunkSize (optional): size of chunks in bytes, a positive integer, defaults to 10 MiB (10 \* 1024 \* 1024)
- sslVerify (optional): should reject invalid TLS certificates, defaults to true
- auth (optional): use either `{ username, password }` for Basic authentication or `{ token }` for bearer authentication. Omit for anonymous access.

Push options (`pushToRegistry`):

- tarball: path to the tar file
- concurrency (optional): maximum simultaneous layer uploads per push, a positive integer that defaults to 4
- image (optional): image name and version, defaults to the repo tags found in the tarball (a leading registry host such as `localhost:5000/` is stripped). Required if the tarball has no repo tags
- onProgress (optional): callback invoked after each acknowledged layer or config chunk and each successful manifest upload. `bytesUploaded` is cumulative for that item and `totalBytes` is its size. Events from concurrent layers may interleave.

The pusher processes every image in a Docker save archive. Each entry must have tags unless you provide an image override for a single-image archive. If two entries resolve to the same repository and tag, the push fails before any uploads begin. Within each entry, blobs are uploaded once per image name and the manifest is pushed for each tag.

The temporary files created while extracting the tarball are removed when the effect finishes, even on failure or interruption. To remove them on Ctrl-C or `SIGTERM`, run the program with `NodeRuntime.runMain` from `@effect/platform-node`, which interrupts the effect on those signals. `Effect.runPromise` does not, so the process exits without removing them.

Errors are tagged and can be handled with `Effect.catchTag`: `ManifestError`, `RegistryError` and `UploadError`. Invalid options fail with `SchemaError`, and file system failures outside the tarball (such as an unwritable temp directory) fail with `PlatformError`.

## Examples

### Effect quickstart

```typescript
import { Effect } from 'effect';
import { makeDockerTarPusherLayer, pushToRegistry } from 'docker-tar-pusher';

const options = {
  registryUrl: 'http://localhost:5000',
  tarball: 'path/to/file.tar'
};

await Effect.runPromise(
  pushToRegistry(options).pipe(Effect.provide(makeDockerTarPusherLayer(options)))
);
```

### Complete example

```typescript
import { NodeRuntime } from '@effect/platform-node';
import { Effect } from 'effect';
import {
  type DockerTarPusherOptions,
  makeDockerTarPusherLayer,
  type PushOptions,
  pushToRegistry
} from 'docker-tar-pusher';

const options = {
  registryUrl: 'http://localhost:5000',
  tarball: 'path/to/file.tar',
  chunkSize: 8 * 1024 * 1024,
  sslVerify: false,
  auth: {
    username: 'testuser',
    password: 'testpassword'
  },
  image: {
    name: 'my-image',
    version: '1.2.3'
  },
  onProgress: ({ type, current, total, item, bytesUploaded, totalBytes }) => {
    console.log(`[${type}] ${current}/${total} ${item} ${bytesUploaded}/${totalBytes} bytes`);
  }
} satisfies DockerTarPusherOptions & PushOptions;

const program = pushToRegistry(options).pipe(
  Effect.catchTag('RegistryError', (e) => Effect.logError(`${e.message} (${e.statusCode})`)),
  Effect.provide(makeDockerTarPusherLayer(options))
);

NodeRuntime.runMain(program);
```

## License

[MIT](LICENSE)

Inspired by [dockerregistrypusher](https://github.com/Razikus/dockerregistrypusher)
