import express, { Router } from "express";
import * as adminService from "../services/adminService.js";
import { jwtAuth } from "../middleware/jwtAuth.js";

const router = Router();

// logged-in users only. the service then lets staff through and nobody else
router.use(jwtAuth);

router.get("/payments", async (req, res) => {
  res.json(await adminService.listPayments(req.user));
});

router.post("/outbox/:id/requeue", async (req, res) => {
  res.json(await adminService.requeueJob(req.user, req.params.id, new Date()));
});

router.get("/mock-provider", async (req, res) => {
  res.json(await adminService.getMockProvider(req.user));
});

router.put("/mock-provider", express.json(), async (req, res) => {
  res.json(await adminService.setMockProvider(req.user, req.body));
});

export default router;
