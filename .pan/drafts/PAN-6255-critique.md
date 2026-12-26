plan-digest: 8cb0500420179c56f7da97fea7af2992c2c56a1b2a08cc28e2364bb3460a0f97

## blocks-the-design: failed config write still releases the key

WI-3 says `ensureCliproxyClientKey` catches `deps.writeConfig()` errors, then returns any non-null `client-key` file without checking `config.yaml` again. The existing writer creates or reuses key material before `writeFile(opts.configPath, out.yaml)` at [src/lib/cliproxy-config-files.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6255/src/lib/cliproxy-config-files.ts), lines 98-124. If that final write fails, the proposed reader hands agents a key the proxy does not accept. This directly violates FR-4's “config is brought in line first” requirement. Let write errors reject, and after a successful write require `configAcceptsClientKey(configPath, key)` before returning. Add a test where the key file exists but `writeConfig` rejects or leaves config without the key.

## blocks-the-design: empty-file repair is not atomic

WI-1 handles `link(tmp, path)` returning `EEXIST` by reading the target and, if empty, calling `writeManagementKeyFile(path, key)`. That helper uses in-place `writeFile` at [src/lib/cliproxy-config-files.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6255/src/lib/cliproxy-config-files.ts), lines 35-39. Two processes starting with the same empty `client-key` file can each read null, write different keys, and return different values; a reader can also observe a partially written key. The planned concurrency test covers only a missing file. Specify one winner for empty-file repair as well, using an atomic compare/claim mechanism, and test concurrent repair of a pre-existing empty file.

## blocks-the-design: fast path leaves an exposed key file

FR-1 requires `client-key` mode 0600. WI-3's fast path calls `readManagementKeyFile` and `configAcceptsClientKey`, then returns without touching file permissions. The existing reader only reads and trims at [src/lib/cliproxy-config-files.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6255/src/lib/cliproxy-config-files.ts), lines 25-33. Thus a pre-existing key file with mode 0644 remains readable to other local users indefinitely, even though WI-1's `ensureClientKeyFile` would correct it. Route fast-path reads through a helper that enforces 0600, and test an existing accepted key with permissive mode.

## sharpens-framing: routing tests still assert the retired key

The PRD says WI-3 runs `tests/lib/agents-auth-routing.test.ts`, but WI-3 changes neither its mock nor its expectations. At [tests/lib/agents-auth-routing.test.ts](/home/eltmon/Projects/overdeck/workspaces/feature-pan-6255/tests/lib/agents-auth-routing.test.ts), lines 44-46, 116, 165 and 274, the mock and assertions still use the retired literal. These tests would pass while saying nothing about the new provider-env value. Update the fixture to a runtime-built per-install key and assert that the async `getCliproxyClientEnv` result is awaited on both routes.
