import { serveWorker } from "../../foundation/worker_request.js";
import { serializeGoldenRequest } from "./golden_export_request.js";

serveWorker(self, serializeGoldenRequest);
