import { serveWorker } from "../../foundation/worker_request.js";
import { parseAigRequest } from "./parse_request.js";

serveWorker(self, parseAigRequest);
