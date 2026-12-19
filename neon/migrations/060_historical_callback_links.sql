-- Allow verified historical consultation callbacks to link without inventing a saved callback review.
alter table callback_task_links
  alter column callback_review_id drop not null,
  alter column creation_receipt_id drop not null,
  add column historical_link_receipt_id uuid unique references command_receipts(id) on delete restrict;

alter table callback_task_links
  add constraint callback_task_links_origin_check check (
    (callback_review_id is not null and creation_receipt_id is not null and historical_link_receipt_id is null)
    or (callback_review_id is null and creation_receipt_id is null and historical_link_receipt_id is not null)
  );
