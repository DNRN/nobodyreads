import { z } from "zod";

/** Page create/update form (POST /admin/editor/save). */
export const pageFormSchema = z.object({
  id: z.string().trim().optional(),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Slug is required")
    .regex(/^[a-z0-9-]+$/, "Slug must be lowercase letters, numbers, and hyphens"),
  title: z.string().trim().min(1, "Title is required").max(200),
  content: z.string().default(""),
  excerpt: z.string().trim().max(500).default(""),
  tags: z.string().default(""),
  date: z.string().optional(),
  published: z.literal("on").optional(),
  kind: z.enum(["home", "page", "post"]).default("post"),
  nav_label: z.string().trim().optional(),
  nav_order: z.string().optional(),
  // Reliable on/off encoding: the editor renders a hidden "off" field before
  // the checkbox "on", so an unchecked box still submits a value. Absent only
  // for forms without the control (non-post kinds / older clients).
  comments_enabled: z.string().optional(),
  in_feed: z.string().optional(),
  // The enum lives here rather than as a SQLite CHECK constraint: SQLite cannot
  // ALTER a CHECK in, so a migrated database would lack it while a fresh one
  // had it — a silent behavioural fork. Validate on the way in instead.
  access_tier: z.enum(["public", "members", "paid"]).default("public"),
  /** One-off price in major units as typed ("3.50"); converted to cents on save. */
  price_amount: z.string().trim().optional(),
  // "audio" makes a post an episode of `audio_media_id`, "video" a video of
  // `video_media_id`. Absent = keep whatever the post already is (forms without
  // the control, like `in_feed`).
  content_type: z.enum(["post", "audio", "video"]).optional(),
  audio_media_id: z.string().trim().max(100).optional(),
  video_media_id: z.string().trim().max(100).optional(),
  episode_number: z.string().trim().regex(/^\d{0,5}$/, "Episode number must be a whole number").optional(),
  season_number: z.string().trim().regex(/^\d{0,5}$/, "Season number must be a whole number").optional(),
  seo_og_image: z.string().trim().max(500).optional(),
  seo_twitter_card: z.enum(["summary", "summary_large_image"]).optional(),
  /**
   * "on" = email subscribers when this save publishes the post. Absent = no
   * email: the author chooses in the publish dialog (ADR 0002).
   */
  notify: z.literal("on").optional(),
});
export type PageFormData = z.infer<typeof pageFormSchema>;

/** Collection create/update form (POST /admin/collections/save). */
export const viewFormSchema = z.object({
  id: z.string().trim().optional(),
  slug: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, "Slug is required")
    .regex(/^[a-z0-9-]+$/, "Slug must be lowercase letters, numbers, and hyphens"),
  title: z.string().trim().min(1, "Title is required"),
  kind: z.enum(["post_list", "custom"]).default("post_list"),
  published: z.literal("on").optional(),
  limit: z.string().optional(),
  query: z.string().optional(),
  template: z.string().optional(),
});
export type ViewFormData = z.infer<typeof viewFormSchema>;

/** Site template save form (POST /admin/layout/save). */
export const siteTemplateFormSchema = z.object({
  template: z.string().min(1, "Template JSON is required"),
});
export type SiteTemplateFormData = z.infer<typeof siteTemplateFormSchema>;

/** Subscribe form (POST /api/subscribe). */
export const subscribeFormSchema = z.object({
  email: z.string().trim().toLowerCase().email("Please provide a valid email address"),
});
export type SubscribeFormData = z.infer<typeof subscribeFormSchema>;

/** Login form (POST /admin/login). */
export const loginFormSchema = z.object({
  password: z.string().min(1, "Password is required"),
});
export type LoginFormData = z.infer<typeof loginFormSchema>;

/** Member signup form (POST /api/members/signup). */
export const memberSignupFormSchema = z.object({
  email: z.string().trim().toLowerCase().email("Please provide a valid email address"),
  password: z.string().min(8, "Password must be at least 8 characters"),
  display_name: z.string().trim().max(100).optional(),
  next: z.string().optional(),
});
export type MemberSignupFormData = z.infer<typeof memberSignupFormSchema>;

/** Member login form (POST /api/members/login). */
export const memberLoginFormSchema = z.object({
  email: z.string().trim().toLowerCase().email("Please provide a valid email address"),
  password: z.string().min(1, "Password is required"),
  next: z.string().optional(),
});
export type MemberLoginFormData = z.infer<typeof memberLoginFormSchema>;
