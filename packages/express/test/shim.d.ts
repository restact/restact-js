// express-4 is a dev alias for Express 4; it ships no types of its own, so reuse the Express 5 ones.
declare module "express-4" {
  import express from "express";
  export default express;
}
