-- A guided official quotation derives from exactly one lead or one existing client.
-- Existing lead rows remain unchanged. Renewal quotations never require a lead.
alter table guided_quotation_pdfs alter column lead_id drop not null;
alter table guided_quotation_pdfs
  add column if not exists client_id uuid references clients(id) on delete restrict;
alter table guided_quotation_pdfs drop constraint if exists guided_quotation_pdf_one_subject;
alter table guided_quotation_pdfs add constraint guided_quotation_pdf_one_subject
  check ((lead_id is not null)::int + (client_id is not null)::int = 1);
create index if not exists guided_quotation_pdfs_by_client
  on guided_quotation_pdfs(client_id) where client_id is not null;
