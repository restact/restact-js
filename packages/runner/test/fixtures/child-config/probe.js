// Resolves "probe-dep" only through the deno.json beside it, so a child started without --no-config prints a marker.
import dep from "probe-dep";

console.log(dep);
