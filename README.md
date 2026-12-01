# opencode-notify

Cross-platform desktop and Telegram notification plugin for OpenCode.

## Packages

| Package | Scope | Description |
|---------|-------|-------------|
| [`@nomli/opencode-notify`](./packages/opencode-plugin) | Local | OpenCode plugin — built from the repository |
| `@repo/core` | Private | Shared notification logic (request state, dedupe) |
| `@repo/protocol` | Private | Wire protocol schemas and parsers (v1) |
| `@repo/server` | Private | Relay server (Fastify + WebSocket + Telegram bot) |

## Quick start

```bash
npm ci
npm run build
```

See the [operations guide](./docs/operations.md#install-the-plugin-from-source)
to load the local plugin in OpenCode and deploy the relay.

## Development

```bash
npm ci
npm run build
npm run typecheck
npm run lint
npm run test
```

Requires Node.js >= 22.

## Documentation

- [Configuration reference](./docs/configuration.md)
- [Wire protocol specification](./docs/protocol.md)
- [Operations guide](./docs/operations.md)

## License

[MIT](./LICENSE)
