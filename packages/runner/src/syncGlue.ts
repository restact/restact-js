// jco's glue for the synchronous builds calls WebAssembly.promising twice at every instantiation and reads neither
// result. Where the engine has no JSPI (Node 22, and Node 24 before 24.20.0) each call throws, and a throw from inside
// that generated function, over 10,000 lines long, takes about 5 ms (#796). This gives the glue a promising that returns
// its argument. Never pass it to a JSPI build, which needs the engine's own. A jco with bytecodealliance/jco#2631 no
// longer needs it.
export const syncGlue = () => ({
  shim: {
    globals: {
      WebAssembly: Object.create(WebAssembly, {
        // No prototype: Object.create would read a get or set left on Object.prototype and throw.
        promising: { __proto__: null, value: (f: unknown) => f } as PropertyDescriptor,
      }) as typeof WebAssembly,
    },
  },
});
