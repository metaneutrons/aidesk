import { jobResumeInput, jobResumeResult, workHealth } from "../../../domain/work-health";
import { getWorkHealth, resumeJob } from "../../work-health";
import type { Route } from "../route-types";

export const WorkHealthRoutes: Route[] = [
  {
    id: "operations.work_health",
    mcp: { tool: "work_health" },
    method: "GET",
    path: "/operations/work",
    tag: "Operations",
    summary:
      "For every project the caller manages: jobs that hang, wait too long, failed for good or may have been sent without the system knowing, customer mail not yet turned into tickets, replies that did not go out and failing connections, with incidents grouped by kind and cause and the ids of their jobs",
    access: "project.manage",
    response: workHealth,
    run: ({ principal }) => getWorkHealth(principal),
  },
  {
    id: "operations.job_resume",
    mcp: {
      not: "A person decides whether failed work, which may already have reached a customer, runs again",
    },
    method: "POST",
    path: "/operations/jobs/{jobId}/resume",
    tag: "Operations",
    summary:
      "Runs a job again that failed for good or whose process went away; a dispatch that may have reached its provider needs acceptDuplicate",
    access: "project.manage",
    body: jobResumeInput,
    response: jobResumeResult,
    run: ({ principal, params, input }) => resumeJob(principal, params.jobId ?? "", input),
  },
];
