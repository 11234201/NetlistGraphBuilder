import { serveWorker } from "../../foundation/worker_request.js";
import { createNetlistBatchParser } from "./parse_request.js";

serveWorker(self, createNetlistBatchParser());
