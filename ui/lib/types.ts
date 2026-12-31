export type Status =
  | "QUEUED"
  | "DOWNLOADING"
  | "UPLOADING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

/** A download as returned by the AWS API. */
export type Download = {
  id: string;
  status: Status;
  source: string;
  created_at: number;
  updated_at: number;
  completed_at?: number;
  name?: string;
  total_bytes?: number;
  downloaded_bytes?: number;
  uploaded_bytes?: number;
  download_rate?: number;
  peers?: number;
  progress_percent?: number;
  error?: string;
};

export type DownloadFile = { path: string; size: number; url: string };

export type DownloadDetail = Download & {
  s3_uri?: string;
  files?: DownloadFile[];
  next_token?: string;
};

export function isActive(download: Download) {
  return ["QUEUED", "DOWNLOADING", "UPLOADING"].includes(download.status);
}
