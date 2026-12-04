// What a launcher gives the spawn: an argv prefix (empty, or a wrapper that runs the rest), and the real Node and package
// paths the child runs from. 6b to 6d add the wrappers that build one.
export type Launcher = Readonly<{ prefix: readonly string[]; node: string; root: string }>;
