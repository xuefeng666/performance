import { z } from "zod";

export const createJobSchema = z.object({
  projectName: z
    .string()
    .min(1)
    .max(64)
    .regex(/^[a-z0-9-]+$/, "projectName must match ^[a-z0-9-]+$"),
  repo: z.object({
    url: z.string().min(1),
    branchOrCommit: z.string().optional(),
    authRef: z.string().nullable().optional(),
  }),
  targets: z
    .array(
      z.object({
        name: z.string().min(1),
        url: z.string().url(),
      }),
    )
    .min(1)
    .max(3),
  auth: z
    .object({
      mode: z.enum(["none", "cookie", "account"]),
      credentialRef: z.string().nullable().optional(),
      cookieHeader: z.string().nullable().optional(),
      bearerToken: z.string().nullable().optional(),
    })
    .optional(),
  scenario: z
    .object({
      mode: z.enum(["auto", "script"]),
      scriptRef: z.string().nullable().optional(),
      maxSteps: z.number().int().min(1).max(50).optional(),
    })
    .optional(),
  runtimeProfile: z
    .object({
      device: z.enum(["mobile", "desktop"]).optional(),
      network: z.enum(["fast-4g", "slow-4g", "wifi"]).optional(),
      cpuThrottle: z.union([z.literal(1), z.literal(2), z.literal(4), z.literal(6)]).optional(),
    })
    .optional(),
  sampling: z
    .object({
      count: z.number().int().min(1).max(7).optional(),
      warmup: z.number().int().min(0).max(3).optional(),
    })
    .optional(),
  focus: z.array(z.enum(["lcp", "inp", "network", "bundle", "main-thread"])).optional(),
  metadata: z
    .object({
      triggerSource: z.string().optional(),
      requestedBy: z.string().optional(),
    })
    .optional(),
});

export type CreateJobPayload = z.infer<typeof createJobSchema>;

export const createSessionSchema = z.object({
  targetUrl: z.string().url(),
  label: z.string().min(1).max(80).optional(),
  useAutoCookie: z.boolean().optional(),
  cookieHeader: z.string().min(1).optional(),
  bearerToken: z.string().min(1).optional(),
  controlMode: z.enum(["controlled_window", "attach_chrome"]).optional(),
});

export type CreateSessionPayload = z.infer<typeof createSessionSchema>;

export const pairSessionSchema = z.object({
  secret: z.string().min(16).max(256),
  marker: z.string().min(4).max(512),
});

export type PairSessionPayload = z.infer<typeof pairSessionSchema>;
