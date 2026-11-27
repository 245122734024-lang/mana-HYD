const { app } = require("@azure/functions");
const S = require("../lib/store");

const json = (status, body) => ({ status, jsonBody: body, headers: { "Cache-Control": "no-store" } });

// Returns an error response if the caller is not the admin, otherwise null.
async function guard(request) {
  const result = await S.checkAdmin(request);
  if (result === "limited") return json(429, { error: "Too many wrong attempts. Try again later." });
  if (result === "wrong") return json(401, { error: "Wrong admin key." });
  return null;
}

// POST /api/manage/reports/{id}/status   body: { "status": "Solved" | "Open" }
app.http("adminSetStatus", {
  route: "manage/reports/{id}/status",
  methods: ["POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const denied = await guard(request);
      if (denied) return denied;
      const id = request.params.id;
      if (!S.isValidReportId(id)) return json(400, { error: "Invalid report." });
      let b;
      try { b = await request.json(); } catch { return json(400, { error: "Invalid request." }); }
      if (!["Open", "Solved"].includes(b.status)) return json(400, { error: "Invalid status." });
      const update = { partitionKey: "r", rowKey: id, status: b.status };
      if (b.status === "Open") {
        // Reopening wipes any earlier "solved" proof
        update.solveStatus = "";
        update.solveNote = "";
        update.solveIso = "";
        await S.getContainer().deleteBlob(id + "-solved").catch(() => {});
      } else {
        update.solveStatus = "Approved"; // admin override: solved without a photo
      }
      await S.getTable("reports").updateEntity(update, "Merge");
      return json(200, { ok: true, status: b.status });
    } catch (err) {
      if (err.statusCode === 404) return json(404, { error: "Report not found." });
      context.error(err);
      return json(500, { error: "Failed." });
    }
  },
});

// DELETE /api/manage/reports/{id}
app.http("adminDelete", {
  route: "manage/reports/{id}",
  methods: ["DELETE"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const denied = await guard(request);
      if (denied) return denied;
      const id = request.params.id;
      if (!S.isValidReportId(id)) return json(400, { error: "Invalid report." });
      await S.getTable("reports").deleteEntity("r", id).catch((e) => { if (e.statusCode !== 404) throw e; });
      await S.getContainer().deleteBlob(id).catch(() => {});
      await S.getContainer().deleteBlob(id + "-solved").catch(() => {});
      return json(200, { ok: true });
    } catch (err) {
      context.error(err);
      return json(500, { error: "Failed." });
    }
  },
});

// GET /api/manage/check : lets the admin page test the key
app.http("adminCheck", {
  route: "manage/check",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const denied = await guard(request);
      if (denied) return denied;
      return json(200, { ok: true });
    } catch (err) {
      context.error(err);
      return json(500, { error: "Failed." });
    }
  },
});

// GET /api/manage/reports : full list for the admin page (includes pending notes)
app.http("adminList", {
  route: "manage/reports",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const denied = await guard(request);
      if (denied) return denied;
      const out = [];
      const iter = S.getTable("reports").listEntities({ queryOptions: { filter: "PartitionKey eq 'r'" } });
      for await (const e of iter) {
        out.push(S.toAdminReport(e));
        if (out.length >= 3000) break;
      }
      out.sort((a, b) => b.createdAt - a.createdAt);
      return json(200, out);
    } catch (err) {
      context.error(err);
      return json(500, { error: "Failed." });
    }
  },
});

// POST /api/manage/reports/{id}/solve-decision   body: { "decision": "approve" | "reject" }
app.http("adminSolveDecision", {
  route: "manage/reports/{id}/solve-decision",
  methods: ["POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const denied = await guard(request);
      if (denied) return denied;
      const id = request.params.id;
      if (!S.isValidReportId(id)) return json(400, { error: "Invalid report." });
      let b;
      try { b = await request.json(); } catch { return json(400, { error: "Invalid request." }); }
      if (!["approve", "reject"].includes(b.decision)) return json(400, { error: "Invalid decision." });

      const reports = S.getTable("reports");
      const rep = await reports.getEntity("r", id);
      if (rep.solveStatus !== "Pending") return json(409, { error: "There is no pending solved photo for this report." });

      if (b.decision === "approve") {
        await reports.updateEntity({ partitionKey: "r", rowKey: id, status: "Solved", solveStatus: "Approved" }, "Merge");
      } else {
        await reports.updateEntity({ partitionKey: "r", rowKey: id, solveStatus: "", solveNote: "", solveIso: "" }, "Merge");
        await S.getContainer().deleteBlob(id + "-solved").catch(() => {});
      }
      return json(200, { ok: true, decision: b.decision });
    } catch (err) {
      if (err.statusCode === 404) return json(404, { error: "Report not found." });
      context.error(err);
      return json(500, { error: "Failed." });
    }
  },
});
