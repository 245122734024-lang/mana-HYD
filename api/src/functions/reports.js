const { app } = require("@azure/functions");
const crypto = require("crypto");
const S = require("../lib/store");

const json = (status, body) => ({ status, jsonBody: body, headers: { "Cache-Control": "no-store" } });

// ---------- GET /api/reports : list everything ----------
app.http("listReports", {
  route: "reports",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const out = [];
      const iter = S.getTable("reports").listEntities({
        queryOptions: { filter: "PartitionKey eq 'r'" },
      });
      for await (const e of iter) {
        out.push(S.toPublicReport(e));
        if (out.length >= 3000) break;
      }
      out.sort((a, b) => b.createdAt - a.createdAt);
      return json(200, out);
    } catch (err) {
      context.error(err);
      return json(500, { error: "Could not load reports." });
    }
  },
});

// ---------- GET /api/boundaries : outlines used by the website for location checks ----------
app.http("getBoundaries", {
  route: "boundaries",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async () => ({
    status: 200,
    jsonBody: S.BOUNDARIES,
    headers: { "Cache-Control": "public, max-age=86400" },
  }),
});

// ---------- POST /api/reports : create a report ----------
app.http("createReport", {
  route: "reports",
  methods: ["POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();

      const len = Number(request.headers.get("content-length") || 0);
      if (len > 3 * 1024 * 1024) return json(413, { error: "Photo is too large." });

      let b;
      try { b = await request.json(); } catch { return json(400, { error: "Invalid request." }); }

      // Honeypot: real people never fill this hidden field.
      if (b.website) return json(400, { error: "Rejected." });

      const title = S.cleanText(b.title, 80);
      const description = S.cleanText(b.description, 240) || "Citizen-reported civic issue.";
      let area = S.cleanText(b.area, 60);
      const category = b.category;
      const lat = Number(b.lat);
      const lng = Number(b.lng);

      if (!title) return json(400, { error: "Please enter the main problem." });
      if (!S.CATEGORIES.includes(category)) return json(400, { error: "Invalid category." });
      if (!/^[\p{L}\p{N} .,'()\-]{1,60}$/u.test(area)) return json(400, { error: "Invalid area." });
      // Real Telangana outline (not just a box), and Hyderabad check
      const where = S.locate(lat, lng);
      if (where === "outside") {
        return json(400, { error: "Location must be inside Telangana." });
      }
      if (where === "telangana") area = S.OUTSIDE_HYD; // pinned in Telangana but not in Hyderabad
      else if (area === S.OUTSIDE_HYD) return json(400, { error: "Please choose an area in Hyderabad." });
      if (!S.isValidDeviceId(b.deviceId)) return json(400, { error: "Invalid device." });
      const photo = S.parsePhoto(b.photo);
      if (!photo) return json(400, { error: "A valid photo (JPEG/PNG/WebP, under 1.5 MB) is required." });

      // Rate limit per IP
      const ipKey = "c_" + S.clientIpHash(request);
      if ((await S.countRecent(ipKey, 3600 * 1000)) >= S.REPORTS_PER_HOUR) {
        return json(429, { error: "Too many reports from your network. Please try again in an hour." });
      }

      const id = crypto.randomUUID();
      await S.getContainer().getBlockBlobClient(id).uploadData(photo.buffer, {
        blobHTTPHeaders: { blobContentType: photo.contentType },
      });

      const entity = {
        partitionKey: "r",
        rowKey: id,
        title, category, description, area,
        lat, lng,
        likes: 1,
        status: "Open",
        createdIso: new Date().toISOString(),
      };
      await S.getTable("reports").createEntity(entity);
      await S.getTable("votes").createEntity({ partitionKey: id, rowKey: b.deviceId });
      await S.recordAction(ipKey);

      return json(201, S.toPublicReport(entity));
    } catch (err) {
      context.error(err);
      return json(500, { error: "Could not save the report. Please try again." });
    }
  },
});

// ---------- POST /api/reports/{id}/vote : toggle upvote for this device ----------
app.http("voteReport", {
  route: "reports/{id}/vote",
  methods: ["POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const id = request.params.id;
      if (!S.isValidReportId(id)) return json(400, { error: "Invalid report." });
      let b;
      try { b = await request.json(); } catch { return json(400, { error: "Invalid request." }); }
      if (!S.isValidDeviceId(b.deviceId)) return json(400, { error: "Invalid device." });

      const ipKey = "v_" + S.clientIpHash(request);
      if ((await S.countRecent(ipKey, 3600 * 1000)) >= S.VOTES_PER_HOUR) {
        return json(429, { error: "Too many votes. Please slow down." });
      }
      await S.recordAction(ipKey);

      const reports = S.getTable("reports");
      const votes = S.getTable("votes");

      let liked;
      try {
        await votes.getEntity(id, b.deviceId);
        await votes.deleteEntity(id, b.deviceId);
        liked = false;
      } catch (e) {
        if (e.statusCode !== 404) throw e;
        await votes.createEntity({ partitionKey: id, rowKey: b.deviceId });
        liked = true;
      }

      // Update the counter (retry if two people vote at the same moment)
      for (let i = 0; i < 4; i++) {
        let rep;
        try { rep = await reports.getEntity("r", id); }
        catch (e) { if (e.statusCode === 404) return json(404, { error: "Report not found." }); throw e; }
        const likes = Math.max(0, (rep.likes || 0) + (liked ? 1 : -1));
        try {
          await reports.updateEntity({ partitionKey: "r", rowKey: id, likes }, "Merge", { etag: rep.etag });
          return json(200, { liked, likes });
        } catch (e) {
          if (e.statusCode !== 412) throw e;
        }
      }
      return json(409, { error: "Busy, please try again." });
    } catch (err) {
      context.error(err);
      return json(500, { error: "Could not record the vote." });
    }
  },
});

// ---------- GET /api/photos/{id} : serve a report photo ----------
app.http("getPhoto", {
  route: "photos/{id}",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const id = request.params.id;
      if (!S.isValidReportId(id)) return { status: 404 };
      const blob = S.getContainer().getBlobClient(id);
      const buf = await blob.downloadToBuffer();
      const props = await blob.getProperties();
      return {
        status: 200,
        body: buf,
        headers: {
          "Content-Type": props.contentType || "image/jpeg",
          "Cache-Control": "public, max-age=86400",
          "X-Content-Type-Options": "nosniff",
        },
      };
    } catch (err) {
      if (err.statusCode === 404) return { status: 404 };
      context.error(err);
      return { status: 500 };
    }
  },
});

// ---------- POST /api/reports/{id}/solve-request : visitor sends proof that it is fixed ----------
app.http("requestSolved", {
  route: "reports/{id}/solve-request",
  methods: ["POST"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const id = request.params.id;
      if (!S.isValidReportId(id)) return json(400, { error: "Invalid report." });

      const len = Number(request.headers.get("content-length") || 0);
      if (len > 3 * 1024 * 1024) return json(413, { error: "Photo is too large." });
      let b;
      try { b = await request.json(); } catch { return json(400, { error: "Invalid request." }); }

      if (b.website) return json(400, { error: "Rejected." });
      if (!S.isValidDeviceId(b.deviceId)) return json(400, { error: "Invalid device." });
      const photo = S.parsePhoto(b.photo);
      if (!photo) return json(400, { error: "A photo of the solved issue is required (JPEG/PNG/WebP, under 1.5 MB)." });
      const note = S.cleanText(b.note, 240);

      const ipKey = "s_" + S.clientIpHash(request);
      if ((await S.countRecent(ipKey, 3600 * 1000)) >= S.SOLVES_PER_HOUR) {
        return json(429, { error: "Too many requests from your network. Please try again later." });
      }

      const reports = S.getTable("reports");
      let rep;
      try { rep = await reports.getEntity("r", id); }
      catch (e) { if (e.statusCode === 404) return json(404, { error: "Report not found." }); throw e; }
      if (rep.status === "Solved") return json(409, { error: "This issue is already marked solved." });
      if (rep.solveStatus === "Pending") return json(409, { error: "A solved photo is already waiting for admin approval." });

      await S.getContainer().getBlockBlobClient(id + "-solved").uploadData(photo.buffer, {
        blobHTTPHeaders: { blobContentType: photo.contentType },
      });
      try {
        // etag makes sure two people can't both submit at the same moment
        await reports.updateEntity(
          { partitionKey: "r", rowKey: id, solveStatus: "Pending", solveNote: note, solveIso: new Date().toISOString() },
          "Merge",
          { etag: rep.etag }
        );
      } catch (e) {
        if (e.statusCode === 412) return json(409, { error: "Someone else just submitted proof. Please refresh." });
        throw e;
      }
      await S.recordAction(ipKey);
      const updated = await reports.getEntity("r", id);
      return json(200, S.toPublicReport(updated));
    } catch (err) {
      context.error(err);
      return json(500, { error: "Could not send the solved photo. Please try again." });
    }
  },
});

// ---------- GET /api/photos/{id}/solved : the "after" photo ----------
// Public only once an admin approved it. Admin (with key) can always view it for review.
app.http("getSolvedPhoto", {
  route: "photos/{id}/solved",
  methods: ["GET"],
  authLevel: "anonymous",
  handler: async (request, context) => {
    try {
      await S.init();
      const id = request.params.id;
      if (!S.isValidReportId(id)) return { status: 404 };
      let rep;
      try { rep = await S.getTable("reports").getEntity("r", id); }
      catch (e) { if (e.statusCode === 404) return { status: 404 }; throw e; }
      const approved = rep.status === "Solved" && rep.solveStatus === "Approved";
      if (!approved && (await S.checkAdmin(request)) !== "ok") return { status: 404 };
      const blob = S.getContainer().getBlobClient(id + "-solved");
      const buf = await blob.downloadToBuffer();
      const props = await blob.getProperties();
      return {
        status: 200,
        body: buf,
        headers: {
          "Content-Type": props.contentType || "image/jpeg",
          "Cache-Control": approved ? "public, max-age=86400" : "no-store",
          "X-Content-Type-Options": "nosniff",
        },
      };
    } catch (err) {
      if (err.statusCode === 404) return { status: 404 };
      context.error(err);
      return { status: 500 };
    }
  },
});
