import { z } from "zod";

// A server-wide, optional accent for the person's assignment indicators.
export const operatorColor = z
  .string()
  .length(7)
  .regex(/^#[0-9a-f]{6}$/i);
export const operatorColorInput = z.object({ color: operatorColor.nullable() });
