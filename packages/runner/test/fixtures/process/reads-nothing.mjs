// The child of 9h.12: it never reads its stdin, so what the host writes past the pipe's buffer stays with the host.
setTimeout(() => {}, 10_000);
