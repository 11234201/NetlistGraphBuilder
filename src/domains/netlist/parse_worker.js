import { serveWorker } from "../../foundation/worker_request.js";
import { parseNetlistRequest } from "./parse_request.js";

serveWorker(self, parseNetlistRequest);
