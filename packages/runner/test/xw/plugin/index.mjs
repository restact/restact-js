// A Miniflare plugin for XW: it turns the wrangler.toml unsafe binding of type "restact-ext" into a service binding
// that Miniflare points at the Node server's Unix socket. The interface is Miniflare's unstable Plugin shape.
const NAME = "restact-ext";

function entries(options) {
  const env = options?.config?.env ?? {};
  return Object.entries(env).filter(
    ([, b]) => b?.type === "unsafe:restact-ext" && b.dev?.plugin?.name === NAME,
  );
}

export const plugins = {
  [NAME]: {
    getBindings(options) {
      return entries(options).map(([name]) => ({ name, service: { name: `restact-ext-${name}` } }));
    },
    getNodeBindings() {
      return {};
    },
    getServices({ options }) {
      return entries(options).map(([name, b]) => ({
        name: `restact-ext-${name}`,
        external: { address: `unix:${b.dev.options.socket}`, http: {} },
      }));
    },
  },
};
