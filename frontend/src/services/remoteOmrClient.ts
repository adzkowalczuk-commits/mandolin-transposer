import type { OMRJobStatusResponse, TransposeConfig } from "../types/transposer";

const OMR_URL_STORAGE_KEY = "mandolin_transposer_omr_server_url";

export function getSavedOmrServerUrl(): string {
  try {
    return window.localStorage.getItem(OMR_URL_STORAGE_KEY) ?? "";
  } catch {
    return "";
  }
}

export function saveOmrServerUrl(url: string): string {
  const cleaned = url.trim().replace(/\/+$/, "");
  try {
    window.localStorage.setItem(OMR_URL_STORAGE_KEY, cleaned);
  } catch {
    // Ignore storage quota errors
  }
  return cleaned;
}

function buildUrl(baseUrl: string, path: string): string {
  const normalized = baseUrl.trim().replace(/\/+$/, "");
  if (!normalized) {
    throw new Error(
      "No Remote OMR Server URL configured. Enter your FastAPI server URL (e.g. http://127.0.0.1:8000) to run PDF/image OMR.",
    );
  }
  return `${normalized}${path}`;
}

async function parseOmrResponse<T>(res: Response): Promise<T> {
  if (!res.ok) {
    let detail = `Remote OMR request failed (${res.status})`;
    try {
      const body = (await res.json()) as { detail?: unknown };
      if (typeof body.detail === "string") detail = body.detail;
    } catch {
      // ignore non-JSON body
    }
    throw new Error(detail);
  }
  return (await res.json()) as T;
}

export async function submitRemoteOmrJob(params: {
  serverUrl: string;
  file: File;
  config: TransposeConfig;
  title?: string;
}): Promise<OMRJobStatusResponse> {
  const form = new FormData();
  form.append("file", params.file);
  form.append("config_json", JSON.stringify(params.config));
  if (params.title) form.append("title", params.title);

  const res = await fetch(buildUrl(params.serverUrl, "/api/omr/jobs"), {
    method: "POST",
    body: form,
  });
  return parseOmrResponse<OMRJobStatusResponse>(res);
}

export async function pollRemoteOmrJob(
  serverUrl: string,
  jobId: string,
): Promise<OMRJobStatusResponse> {
  const res = await fetch(
    buildUrl(serverUrl, `/api/omr/jobs/${encodeURIComponent(jobId)}`),
  );
  return parseOmrResponse<OMRJobStatusResponse>(res);
}
