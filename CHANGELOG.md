# Changelog

## 4.0.0-beta.1

### Minor Changes

- 1ef88a5: Support caller-supplied registry bearer tokens with `auth: { token }` in the Promise and Effect APIs.

### Patch Changes

- 075359a: Publish all images in Docker save archives, accept null repo tags with an image override, and label gzip-compressed layers correctly.

## 4.0.0-beta.0

### Major Changes

- aa25387: Migrate to Effect v4 and ship as ESM only.

  - Replace axios and valibot with Effect (`HttpClient`, `Schema`).
  - The `DockerTarPusher` class and its `cleanUp()` method are removed. Use `await push(options)` for a Promise or `pushToRegistry(options)` with `makeDockerTarPusherLayer(options)` instead; temporary files are cleaned up automatically when the effect finishes. Run the program with `NodeRuntime.runMain` so Ctrl-C and `SIGTERM` also clean them up.
  - New exports: `pushToRegistry`, `makeDockerTarPusherLayer`, `RegistryService`, `makeRegistryServiceLayer`, `ProgressEvent`, `ProgressCallback`.
  - Errors are tagged (`ManifestError`, `RegistryError`, `UploadError`) and carry their `cause`. Invalid options fail with `SchemaError`, file system failures outside the tarball with `PlatformError`.
  - Basic auth is sent only to the registry origin, not to upload locations on other hosts.
  - Layer uploads default to four at a time. Both `concurrency` and `chunkSize` must be positive integers.
  - Progress callbacks report acknowledged bytes per item. Invalid registry URLs fail schema validation.
  - Repo tags with a registry host (`localhost:5000/app:1.0`) are pushed as `app:1.0`.
  - Package is ESM only (`"type": "module"`) and requires Node 22.12 or later (`engines`), the first version where `require()` of ESM works without a flag.

## 3.0.0

### Major Changes

- 8cad4dd: Update Axios, tar, and Valibot to resolve security advisories. Node.js 22 or newer is required by tar 8.

## 2.1.2

### Patch Changes

- 87a621c: Fix layer accumulation bug when pushing images with multiple RepoTags. Refactor ManifestBuilder into a pure function, consolidate option schemas with defaults via v.parse, and use isAxiosError consistently in registry error handling.

## 2.1.1

### Patch Changes

- 33f5906: improve tooling (pnpm, nvm, GHA, commitlint, changeset, eslint v9, etc...)

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [2.0.1]

### Fixed

- removed unnecessary files

## [2.0.0]

### Added

- exposed `cleanUp` functionality for external use
- exposed `noOpLogger` to disable logs

### Changed

- logger object can be passed instead of setting `quiet: boolean`
- throwing `DockerTarPusherError` errors with relevant context
- using `Promise`s for file operations where applicable
- updated dependency versions

[2.0.0]: https://github.com/karolyp/docker-tar-pusher/compare/v1.0.8...v2.0.0
[2.0.1]: https://github.com/karolyp/docker-tar-pusher/compare/v2.0.0...v2.0.1
