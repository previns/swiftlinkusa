// Public endpoints for www.swiftlinkusa.com (GitHub Pages cannot run server code):
//   POST /customer-application           customer credit application → PDF emailed to SwiftLink
//   GET|POST /rate-confirmations/<token>  customer rate confirmation page data, confirm, signed PDF
//   GET|POST /auto-sign/<token>           customer sets a limit under which rate agreements are signed for them (autosign.js)
//   GET /loads                            the load board, approved carriers only (bids.js)
//   /access/*                             ask for load board access, sign in with an emailed code (access.js)
//   GET|POST /bids/<token>                a load a carrier was emailed, and their rate for it (bids.js)
//   GET|POST /offers/<token>              our counter offer on a carrier's bid: accept it or counter back (counter.js)
//   GET|POST /mail/<token>, /mail/leave   unsubscribe from load emails, or resubscribe (carrier-mail.js)
//   POST /live/<token>                    live truck locations from CarrierView (live.js)
//   /internal/access*, /internal/bids*, /internal/mail*, /internal/live, /internal/ratecons/*                  employee portal only (shared key; see ratecon.js)
import template from "./customer-application.pdf";
import logo from "./logo-white.png";
import { parseApplication, fillPdf, buildGraphMessage } from "./application.js";
import { internalRoute, publicRoute } from "./ratecon.js";
import { publicAutoSign } from "./autosign.js";
import { internalAccess, publicAccess } from "./access.js";
import { carrierBoard, internalBids, publicBids } from "./bids.js";
import { publicOffer } from "./counter.js";
import { internalLive, liveHook } from "./live.js";
import { internalMail, publicMail } from "./carrier-mail.js";
import { sendMail } from "./graph.js";
import { json, preflight, verifyHuman } from "./guard.js";

const base = { logo, sendMail, verifyHuman, now: () => Date.now() };

export default {
  async fetch(request, env, ctx) {
    // Work that finishes after the answer is sent (emails), so replies are fast and say nothing by their timing.
    const deps = { ...base, later: (p) => ctx.waitUntil(p) };
    const path = new URL(request.url).pathname;
    if (path.startsWith("/internal/ratecons")) return internalRoute(request, env, deps);
    if (path === "/internal/bids" || path.startsWith("/internal/bids/")) return internalBids(request, env, deps);
    if (path === "/internal/access" || path.startsWith("/internal/access/")) return internalAccess(request, env, deps);
    if (path.startsWith("/internal/mail/")) return internalMail(request, env, deps);
    if (path === "/internal/live") return internalLive(request, env);
    if (path.startsWith("/live/")) { try { return await liveHook(request, env, deps); } catch (error) { console.error("Live position failed", error?.message || error); return json({ error: "Try again" }, 500); } }
    if (path === "/loads" || path.startsWith("/bids/") || path.startsWith("/offers/") || path.startsWith("/access/") || path.startsWith("/mail/")) {
      const board = path === "/loads", { response, allowed } = await preflight(request, env, { path: null, methods: board ? ["GET"] : ["GET", "POST"] });
      if (response) return response;
      try { return await (board ? carrierBoard : path.startsWith("/access/") ? publicAccess : path.startsWith("/mail/") ? publicMail : path.startsWith("/offers/") ? publicOffer : publicBids)(request, env, deps, allowed); }
      catch (error) {
        console.error("Bid request failed", request.method, error?.stack || error);
        return json({ error: "Something went wrong on our side. Please try again in a minute, or email info@swiftlinkusa.com." }, 500, allowed);
      }
    }
    if (path.startsWith("/rate-confirmations/") || path.startsWith("/auto-sign/")) {
      const { response, allowed } = await preflight(request, env, { path: null, methods: ["GET", "POST"] });
      if (response) return response;
      // Any unexpected failure still answers with CORS headers, so the page can show a real message.
      try { return await (path.startsWith("/auto-sign/") ? publicAutoSign : publicRoute)(request, env, deps, allowed); }
      catch (error) {
        console.error("Rate confirmation request failed", request.method, path.replace(/^\/(rate-confirmations|auto-sign)\/[^/]+/, "/$1/<token>"), error?.stack || error);
        return json({ error: "Something went wrong on our side. Please try again in a minute, or call (248) 987-6776." }, 500, allowed);
      }
    }

    const { response, allowed } = await preflight(request, env);
    if (response) return response;

    let form;
    try { form = await request.formData(); } catch { return json({ error: "Invalid submission" }, 400, allowed); }
    // Honeypot: hidden from people, filled by bots. Pretend success so bots don't adapt.
    if (String(form.get("website") ?? "")) return json({ ok: true }, 200, allowed);

    const notHuman = await verifyHuman(form, request, env, allowed);
    if (notHuman) return notHuman;

    const { data, errors } = parseApplication(form);
    if (errors) return json({ error: "Please complete the required fields.", details: errors }, 422, allowed);

    try {
      const pdf = await fillPdf(template, data);
      await sendMail(env, buildGraphMessage({ to: env.TO_ADDRESS, data, pdf }));
    } catch (error) {
      console.error("Customer application failed", error);
      return json({ error: "We could not send your application. Please try again or email info@swiftlinkusa.com." }, 500, allowed);
    }
    return json({ ok: true }, 200, allowed);
  },
};
