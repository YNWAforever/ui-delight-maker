alter table quotes add column sales_brief_id uuid references sales_briefs(id);
alter table sales_briefs add column issued_quote_id uuid references quotes(id), add column accepted_quote_id uuid references quotes(id);
create table sales_quote_reviews (
 quote_id uuid primary key references quotes(id),
 brief_id uuid not null references sales_briefs(id),brief_version integer not null,
 replaces_id uuid references quotes(id),
 pricing jsonb not null, over_budget boolean not null, digest text,
 foreign key(brief_id,brief_version) references sales_brief_versions(brief_id,version)
);
create index sales_quotes_by_brief on quotes(sales_brief_id) where sales_brief_id is not null;
create index sales_review_replacements on sales_quote_reviews(replaces_id) where replaces_id is not null;
