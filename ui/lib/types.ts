export type Status =
  | "QUEUED"
  | "DOWNLOADING"
  | "CONVERTING"
  | "UPLOADING"
  | "COMPLETED"
  | "FAILED"
  | "CANCELLED";

/** A video that was, or is being, converted so that it can play in the browser. */
export type Stream = {
  id: string;
  download_id: string;
  path: string;
  status: Status;
  progress_percent?: number;
  error?: string;
};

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
  /** Only in the list of downloads. */
  streams?: Stream[];
};

export type DownloadFile = { path: string; size: number; url: string; convertible: boolean };

export type DownloadDetail = Download & {
  s3_uri?: string;
  files?: DownloadFile[];
  next_token?: string;
};

export function isActive({ status }: { status: Status }) {
  return ["QUEUED", "DOWNLOADING", "CONVERTING", "UPLOADING"].includes(status);
}
