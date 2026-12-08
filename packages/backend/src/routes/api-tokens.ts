import { Hono } from "hono";
import { z } from "zod";
import { sessionOnly } from "../middleware/auth";
import { createApiToken, listApiTokens, revokeApiToken } from "../services/api-token.service";

const apiTokenRoutes = new Hono();

const createSchema = z.object({ name: z.string().trim().min(1).max(80) });

// A key must not mint or revoke keys, so a leaked key cannot entrench itself.
apiTokenRoutes.use("*", sessionOnly);

apiTokenRoutes.get("/", (c) => {
  return c.json({ success: true, data: listApiTokens(c.get("userId")) });
});

apiTokenRoutes.post("/", async (c) => {
  const { name } = createSchema.parse(await c.req.json());
  const { token, summary } = createApiToken(c.get("userId"), name);
  return c.json({ success: true, data: { ...summary, token } }, 201);
});

apiTokenRoutes.delete("/:id", (c) => {
  if (!revokeApiToken(c.get("userId"), c.req.param("id"))) {
    return c.json({ success: false, error: "Not found" }, 404);
  }
  return c.json({ success: true });
});

export { apiTokenRoutes };
