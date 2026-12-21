
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { DatabaseSync } from "node:sqlite";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";

const root = path.dirname(fileURLToPath(import.meta.url));

const pdfRoot = path.dirname(
    createRequire(import.meta.url)
        .resolve("pdfjs-dist/package.json")
);

const pdfAssetDir = (base, name) =>
    path.join(base, name).replace(/\\/g, "/") + "/";

const catalogue = JSON.parse(
    fs.readFileSync(path.join(root, "catalogue.json"), "utf8")
);

const dbFile = process.env.DB_FILE ||
    path.join(root, "data", "carebot.sqlite");

fs.mkdirSync(path.dirname(dbFile), { recursive: true });

const db = new DatabaseSync(dbFile);

db.exec(`
    PRAGMA journal_mode = WAL;

    CREATE TABLE IF NOT EXISTS assignments (
        id TEXT PRIMARY KEY,
        corporate TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        employee_name TEXT NOT NULL,
        service_id TEXT NOT NULL,
        service_name TEXT NOT NULL,
        kind TEXT NOT NULL,
        draft_id TEXT NOT NULL,
        created_at TEXT NOT NULL,
        UNIQUE(corporate, employee_id, service_id, kind)
    );

    CREATE TABLE IF NOT EXISTS members (
        corporate TEXT NOT NULL,
        employee_id TEXT NOT NULL,
        employee_name TEXT NOT NULL,
        status TEXT NOT NULL,
        activated_at TEXT NOT NULL,
        PRIMARY KEY(corporate, employee_id)
    );
`);

const sessions = new Map();
const drafts = new Map();
const ttl = 3600000;

const random = () => crypto.randomBytes(24).toString("hex");

const fail = (message, status = 400) =>
    Object.assign(new Error(message), { status });

const norm = value =>
    String(value ?? "").trim().replace(/\s+/g, " ");

const normalizeName = value =>
    norm(value).normalize("NFKC").toLowerCase();

const permittedName = value =>
    typeof value === "string" &&
    value.length <= 100 &&
    /^[\p{L}\p{M}][\p{L}\p{M} .'-]*$/u.test(value);


// SESSION MANAGEMENT

function cleanup() {
    const now = Date.now();

    for (const [key, value] of sessions) {
        if (value.expires < now) sessions.delete(key);
    }

    for (const [key, value] of drafts) {
        if (value.expires < now) drafts.delete(key);
    }
}

function session(req) {
    const id = req.headers.cookie?.match(
        /(?:^|;\s*)carebot_session=([a-f0-9]{48})(?:;|$)/
    )?.[1];

    const current = sessions.get(id);

    if (!current || current.expires < Date.now()) {
        throw fail("Session expired. Refresh the page.", 401);
    }

    if (req.headers["x-carebot-session"] !== current.csrf) {
        throw fail("Invalid session.", 403);
    }

    current.expires = Date.now() + ttl;

    return id;
}

function readBody(req, limit = 7 * 1024 * 1024) {
    return new Promise((resolve, reject) => {
        let size = 0;
        const chunks = [];

        req.on("data", chunk => {
            size += chunk.length;

            if (size > limit) {
                reject(fail("File too large.", 413));
                req.destroy();
                return;
            }

            chunks.push(chunk);
        });

        req.on("end", () => {
            try {
                resolve(
                    JSON.parse(Buffer.concat(chunks).toString())
                );
            } catch {
                reject(fail("Invalid request."));
            }
        });

        req.on("error", reject);
    });
}


// DUPLICATE DETECTION
// Check only repeated ID and repeated name in uploaded PDF.

function parseLines(lines) {
    const records = [];
    const employees = [];
    const rejected = [];
    const duplicateDetails = [];

    const ids = new Map();
    const names = new Map();

    for (let i = 0; i < lines.length; i++) {

        const line = lines[i].trim();

        if (
            !line ||
            /^employee\s*(?:_|\s)?id\b/i.test(line) ||
            /^employee list|^synthetic|^page\s+\d+/i.test(line)
        ) continue;

        let parts = line.includes("|")
            ? line.split("|").map(norm)
            : line.includes("\t")
                ? line.split("\t").map(norm)
                : line.split(/\s{2,}/).map(norm);

        if (parts.length === 1) {
            const match = line.match(
                /^([A-Za-z0-9][A-Za-z0-9_-]{1,39})\s+([\p{L}\p{M}][\p{L}\p{M} .'-]{0,99})$/u
            );

            if (match) {
                parts = [match[1], match[2]];
            }
        }

        if (
            parts.length < 2 ||
            !/^(?=[A-Za-z0-9_-]*[0-9])[A-Za-z0-9][A-Za-z0-9_-]{1,39}$/.test(parts[0]) ||
            !permittedName(parts[1])
        ) {
            rejected.push({
                line: i + 1,
                reason: "Unrecognized employee ID/name row"
            });

            continue;
        }

        const employee = {
            employee_id: parts[0].toUpperCase(),
            name: parts[1],
            line: i + 1
        };

        records.push(employee);

        const idKey = employee.employee_id;
        const nameKey = normalizeName(employee.name);

        if (!ids.has(idKey)) ids.set(idKey, []);
        if (!names.has(nameKey)) names.set(nameKey, []);

        ids.get(idKey).push(employee);
        names.get(nameKey).push(employee);
    }

    for (const employee of records) {

        const idMatches = ids.get(employee.employee_id);

        const nameMatches = names.get(
            normalizeName(employee.name)
        );

        const reasons = [];

        if (idMatches.length > 1) {
            const differentNames = new Set(
                idMatches.map(record => normalizeName(record.name))
            );

            reasons.push(
                differentNames.size > 1
                    ? "Repeated employee ID with different names"
                    : "Repeated employee ID"
            );
        }

        if (nameMatches.length > 1) {
            reasons.push(
                "Repeated employee name (potential duplicate)"
            );
        }

        if (reasons.length) {
            const duplicate = {
                ...employee,
                reason: reasons.join("; ") +
                    ". Review required before activation."
            };

            duplicateDetails.push(duplicate);
            rejected.push(duplicate);

        } else {

            employees.push({
                employee_id: employee.employee_id,
                name: employee.name
            });
        }
    }

    return {
        employees,
        rejected,
        duplicateDetails
    };
}


// PDF EXTRACTION

async function extractPdf(data) {

    if (
        data.length < 5 ||
        data.subarray(0, 5).toString() !== "%PDF-"
    ) {
        throw fail("Please select a valid PDF.");
    }

    let task;

    try {
        task = getDocument({
            data: new Uint8Array(data),
            isEvalSupported: false,
            useSystemFonts: false,
            disableFontFace: true,
            stopAtErrors: true,
            standardFontDataUrl:
                pdfAssetDir(pdfRoot, "standard_fonts"),
            cMapUrl:
                pdfAssetDir(pdfRoot, "cmaps"),
            cMapPacked: true,
            wasmUrl:
                pdfAssetDir(pdfRoot, "wasm")
        });

        const document = await task.promise;

        if (document.numPages > 30) {
            throw fail("Maximum 30 pages per PDF.");
        }

        const lines = [];

        for (
            let pageNumber = 1;
            pageNumber <= document.numPages;
            pageNumber++
        ) {
            const page = await document.getPage(pageNumber);
            const content = await page.getTextContent();

            const groups = [];

            for (const item of content.items) {

                if (!item.str || !item.transform) continue;

                const y = item.transform[5];

                let group = groups.find(
                    g => Math.abs(g.y - y) < 2.5
                );

                if (!group) {
                    group = { y, items: [] };
                    groups.push(group);
                }

                group.items.push({
                    x: item.transform[4],
                    s: item.str,
                    w: item.width || 0
                });
            }

            groups.sort((a, b) => b.y - a.y);

            for (const group of groups) {

                group.items.sort((a, b) => a.x - b.x);

                let line = "";
                let right = null;

                for (const item of group.items) {
                    if (
                        right !== null &&
                        item.x - right > 12
                    ) {
                        line += "  ";
                    }

                    line += item.s;
                    right = item.x + item.w;
                }

                if (line.trim()) lines.push(line);
            }

            page.cleanup();
        }

        if (!lines.length) {
            throw fail(
                "No selectable text found. Scanned PDFs require OCR."
            );
        }

        const parsed = parseLines(lines);

        if (
            !parsed.employees.length &&
            !parsed.duplicateDetails.length
        ) {
            throw fail(
                "No employee records detected. Use Employee ID and Name columns."
            );
        }

        if (
            parsed.employees.length +
            parsed.duplicateDetails.length > 1000
        ) {
            throw fail("Maximum 1000 employees per upload.");
        }

        return parsed;

    } catch (error) {

        if (error.status) throw error;

        throw fail(
            "Unable to read PDF. The file may be scanned or damaged."
        );

    } finally {

        if (task) {
            await task.destroy().catch(() => {});
        }
    }
}


// EMPLOYEE DRAFT VALIDATION

function getDraft(id, sid) {

    const draft = drafts.get(id);

    if (
        !draft ||
        draft.sid !== sid ||
        draft.expires < Date.now()
    ) {
        throw fail(
            "Upload session expired. Please upload again.",
            404
        );
    }

    return draft;
}

function validateSelection(sid, payload) {

    const draft = getDraft(payload.draftId, sid);

    if (payload.confirmed !== true) {
        throw fail("Confirmation is required.");
    }

    if (!catalogue.corporates.includes(payload.corporate)) {
        throw fail("Select a valid corporate.");
    }

    if (
        draft.corporate &&
        draft.corporate !== payload.corporate
    ) {
        throw fail(
            "This employee batch belongs to another company.",
            409
        );
    }

    if (
        !Array.isArray(payload.employeeIds) ||
        !payload.employeeIds.length ||
        new Set(payload.employeeIds).size !==
            payload.employeeIds.length
    ) {
        throw fail("Select valid employees.");
    }

    const employeeMap = new Map(
        draft.employees.map(employee => [
            employee.employee_id,
            employee
        ])
    );

    if (
        payload.employeeIds.some(
            id => !employeeMap.has(id)
        )
    ) {
        throw fail(
            "Selection contains excluded or unknown employees."
        );
    }

    return { draft, employeeMap };
}


// EMPLOYEE ACTIVATION

function activateMembers(sid, payload) {

    const { draft, employeeMap } =
        validateSelection(sid, payload);

    const corporate = payload.corporate;

    const find = db.prepare(`
        SELECT employee_name, status
        FROM members
        WHERE corporate = ?
        AND employee_id = ?
    `);

    const prior = db.prepare(`
        SELECT employee_name
        FROM assignments
        WHERE corporate = ?
        AND employee_id = ?
    `);

    const insert = db.prepare(`
        INSERT INTO members (
            corporate,
            employee_id,
            employee_name,
            status,
            activated_at
        ) VALUES (?, ?, ?, ?, ?)
    `);

    let activated = 0;
    let alreadyActive = 0;
    const skipped = [];

    db.exec("BEGIN IMMEDIATE");

    try {

        for (const id of payload.employeeIds) {

            const employee = employeeMap.get(id);

            const existing = find.get(corporate, id);

            const previousRecords = [
                ...(existing ? [existing] : []),
                ...prior.all(corporate, id)
            ];

            const mismatch = previousRecords.find(
                record =>
                    normalizeName(record.employee_name) !==
                    normalizeName(employee.name)
            );

            if (mismatch) {
                skipped.push({
                    employee_id: id,
                    name: employee.name,
                    reason:
                        "Stored employee ID has a different name. Manual review required."
                });

                continue;
            }

            if (existing) {
                if (existing.status === "active") {
                    alreadyActive++;
                } else {
                    skipped.push({
                        employee_id: id,
                        name: employee.name,
                        reason:
                            "Existing inactive member requires manual review."
                    });
                }

                continue;
            }

            insert.run(
                corporate,
                id,
                employee.name,
                "active",
                new Date().toISOString()
            );

            activated++;
        }

        db.exec("COMMIT");

    } catch (error) {

        db.exec("ROLLBACK");
        throw error;
    }

    draft.corporate = corporate;

    return {
        corporate,
        activated,
        alreadyActive,
        skipped
    };
}


// HEALTHCARE SERVICES

function service(kind, id) {
    if (kind === "package") {
        return catalogue.packages.find(
            item => item.id === id
        );
    }

    if (kind === "program") {
        return catalogue.carePrograms
            .flatMap(group => group.options)
            .find(item => item.id === id);
    }
}


// SERVICE ASSIGNMENT

function assign(sid, payload) {

    const { draft, employeeMap } =
        validateSelection(sid, payload);

    const corporate = payload.corporate;

    const selected = service(
        payload.kind,
        payload.serviceId
    );

    if (!selected) {
        throw fail("Choose a valid healthcare service.");
    }

    let assigned = 0;

    const duplicates = [];
    const duplicateDetails = [];

    const insert = db.prepare(`
        INSERT OR IGNORE INTO assignments
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    const existing = db.prepare(`
        SELECT employee_name, service_id, kind, service_name
        FROM assignments
        WHERE corporate = ?
        AND employee_id = ?
    `);

    const member = db.prepare(`
        SELECT employee_name
        FROM members
        WHERE corporate = ?
        AND employee_id = ?
    `);

    db.exec("BEGIN IMMEDIATE");

    try {

        for (const id of payload.employeeIds) {

            const employee = employeeMap.get(id);

            const prior = existing.all(corporate, id);
            const oldMember = member.get(corporate, id);

            const mismatch = [
                ...prior,
                ...(oldMember ? [oldMember] : [])
            ].find(
                record =>
                    normalizeName(record.employee_name) !==
                    normalizeName(employee.name)
            );

            const sameService = prior.find(
                record =>
                    record.service_id === selected.id &&
                    record.kind === payload.kind
            );

            if (mismatch || sameService) {
                duplicates.push(id);

                duplicateDetails.push({
                    employee_id: id,
                    name: employee.name,
                    reason: mismatch
                        ? "Employee identity conflict. Review required."
                        : "Already assigned to " + selected.name
                });

                continue;
            }

            const result = insert.run(
                crypto.randomUUID(),
                corporate,
                id,
                employee.name,
                selected.id,
                selected.name,
                payload.kind,
                payload.draftId,
                new Date().toISOString()
            );

            if (result.changes) {
                assigned++;
            } else {
                duplicates.push(id);

                duplicateDetails.push({
                    employee_id: id,
                    name: employee.name,
                    reason: "This service assignment already exists."
                });
            }
        }

        db.exec("COMMIT");

    } catch (error) {

        db.exec("ROLLBACK");
        throw error;
    }

    draft.corporate = corporate;

    return {
        assigned,
        duplicates,
        duplicateDetails,
        corporate,
        service: selected.name,
        kind: payload.kind
    };
}


// JSON RESPONSE

function json(res, status, data) {
    res.writeHead(status, {
        "Content-Type": "application/json; charset=utf-8",
        "Cache-Control": "no-store"
    });

    res.end(JSON.stringify(data));
}


// SERVER ROUTES

async function handler(req, res) {

    try {

        cleanup();

        const url = new URL(req.url, "http://localhost");

        res.setHeader("X-Content-Type-Options", "nosniff");
        res.setHeader("X-Frame-Options", "DENY");
        res.setHeader("Referrer-Policy", "no-referrer");
        res.setHeader("Cache-Control", "no-store");


        // MAIN WEBSITE

        if (req.method === "GET" && url.pathname === "/") {

            const id = random();
            const csrf = random();

            sessions.set(id, {
                csrf,
                expires: Date.now() + ttl
            });

            res.setHeader(
                "Set-Cookie",
                "carebot_session=" + id +
                "; HttpOnly; SameSite=Strict; Path=/"
            );

            res.setHeader(
                "Content-Type",
                "text/html; charset=utf-8"
            );

            res.end(
                fs.readFileSync(
                    path.join(root, "public", "index.html"),
                    "utf8"
                ).replace("__CAREBOT_CSRF__", csrf)
            );

            return;
        }

        if (!url.pathname.startsWith("/api/")) {
            return json(res, 404, {
                error: "Not found"
            });
        }

        const sid = session(req);


        // CATALOGUE

        if (
            req.method === "GET" &&
            url.pathname === "/api/catalogue"
        ) {
            return json(res, 200, catalogue);
        }


        // EMPLOYEE PDF UPLOAD

        if (
            req.method === "POST" &&
            ["/api/upload", "/api/sample"].includes(url.pathname)
        ) {

            let bytes;

            if (url.pathname === "/api/sample") {
                bytes = fs.readFileSync(
                    path.join(
                        root,
                        "samples",
                        "sample_employee_list.pdf"
                    )
                );
            } else {

                const body = await readBody(req);

                if (typeof body.base64 !== "string") {
                    throw fail("Please select a PDF.");
                }

                bytes = Buffer.from(body.base64, "base64");

                if (bytes.length > 5 * 1024 * 1024) {
                    throw fail("Maximum PDF size is 5 MB.");
                }
            }

            const parsed = await extractPdf(bytes);
            const id = random();

            drafts.set(id, {
                sid,
                expires: Date.now() + ttl,
                ...parsed
            });

            return json(res, 201, {
                draftId: id,
                ...parsed
            });
        }


        // SAMPLE PDF DOWNLOAD

        if (
            req.method === "GET" &&
            url.pathname === "/api/sample.pdf"
        ) {
            res.setHeader("Content-Type", "application/pdf");

            res.setHeader(
                "Content-Disposition",
                'attachment; filename="sample_employee_list.pdf"'
            );

            return res.end(
                fs.readFileSync(
                    path.join(
                        root,
                        "samples",
                        "sample_employee_list.pdf"
                    )
                )
            );
        }


        // ACTIVATION API

        if (
            req.method === "POST" &&
            url.pathname === "/api/activate"
        ) {

            const body = await readBody(req, 1000000);

            return json(
                res,
                201,
                activateMembers(sid, body)
            );
        }


        // SERVICE ASSIGNMENT API

        if (
            req.method === "POST" &&
            url.pathname === "/api/assign"
        ) {

            const body = await readBody(req, 1000000);

            return json(
                res,
                201,
                assign(sid, body)
            );
        }


        // ACTIVATION AND ASSIGNMENT HISTORY

        if (
            req.method === "GET" &&
            url.pathname === "/api/history"
        ) {

            const assignments = db.prepare(`
                SELECT corporate, employee_id, employee_name,
                       service_name, kind, created_at
                FROM assignments
                ORDER BY rowid DESC
                LIMIT 500
            `).all();

            const members = db.prepare(`
                SELECT corporate, employee_id, employee_name,
                       status, activated_at
                FROM members
                ORDER BY rowid DESC
                LIMIT 500
            `).all();

            return json(res, 200, {
                assignments,
                members
            });
        }


        // CHATBOT NAVIGATION

        if (
            req.method === "POST" &&
            url.pathname === "/api/help"
        ) {

            const body = await readBody(req, 10000);

            const message =
                String(body.message || "").toLowerCase();

            let topic = "home";

            if (/history|status|assignment/.test(message)) {
                topic = "history";

            } else if (/upload|pdf|employee|onboard/.test(message)) {
                topic = "upload";

            } else if (/package|checkup|screening/.test(message)) {
                topic = "packages";

            } else if (/wellness|mental|care|program|yoga/.test(message)) {
                topic = "programs";
            }

            return json(res, 200, {
                topic,
                message: "Sure! I can help you with that."
            });
        }

        return json(res, 404, {
            error: "Not found"
        });

    } catch (error) {

        console.error(error.message);

        if (!res.headersSent && !res.destroyed) {
            json(
                res,
                error.status || 500,
                {
                    error: error.status
                        ? error.message
                        : "Unable to complete request."
                }
            );
        }
    }
}

if (
    process.argv[1] &&
    path.resolve(process.argv[1]) ===
        fileURLToPath(import.meta.url)
) {

    const PORT = Number(process.env.PORT || 3210);

    http.createServer(handler).listen(
        PORT,
        "127.0.0.1",
        () => {
            console.log("Healzo AI Assistant running");
            console.log("Activation API enabled");
            console.log("http://127.0.0.1:" + PORT);
        }
    );
}

export {
    handler,
    db,
    extractPdf,
    parseLines,
    catalogue,
    pdfAssetDir
};
