import type { ReactNode } from 'react';

const TYPE_LABELS: Record<string, string> = {
  page: 'Page',
  database: 'Database',
  folder: 'Folder',
  file: 'File',
};

export function typeLabel(resourceType: string) {
  return TYPE_LABELS[resourceType] ?? resourceType;
}

/** Keeps inline parts apart in copied text and for screen readers. CSS shows spacing instead. */
export function Separator() {
  return <span className="visually-hidden"> · </span>;
}

/** One Notion or Google Drive item: its service and title first, then its ID and details. */
export function ResourceLabel({
  service,
  title,
  resourceId,
  children,
}: {
  service: string;
  title: string;
  resourceId: string;
  children?: ReactNode;
}) {
  const label = title || resourceId;
  return (
    <div className="resource">
      <div className="resource-title">
        <span className="badge">{service}</span>
        <Separator />
        <strong>{label}</strong>
      </div>
      <div className="resource-meta">
        {label !== resourceId && (
          <>
            <Separator />
            <code>{resourceId}</code>
          </>
        )}
        {children}
      </div>
    </div>
  );
}
