// The cost text every code with a general opt-out shares (ADR 0024 "Threat model", ruling 21). The external front's
// `external-uncontained` refusal carries it too, so it lives apart from the host-only catalogue.
export const COST_BASE =
  "an engine escape owns a process of the host's uid, with that user's files and network; it reads the host's `environ`, signals the host and the other children, writes the package files and outlives its call, and at Yama scope 0 it reads their memory, credentials and other callers' inputs included. It is for internal systems, trusted code and development; code that an agent able to read untrusted content chose or deployed without a person's review, or with that agent's credential, is not trusted code.";
