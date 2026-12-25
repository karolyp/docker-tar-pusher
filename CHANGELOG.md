# Changelog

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
