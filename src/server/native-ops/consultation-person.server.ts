// Both consultation queries use the same fixed aliases for the private person (pp),
// member (m), campaign (c) and selected session (s).
export const distinguishableConsultationPerson = `(nullif(trim(pp.display_name),'') is not null and trim(pp.display_name) not like '%@%' and nullif(trim(pp.email),'') is not null
   and regexp_count(normalize(pp.display_name, NFKC) collate "und-x-icu", '[[:digit:]]') < 8
   and not exists (
     select 1 from campaign_private_people other
     where other.campaign_id=c.id and nullif(trim(other.display_name),'') is not null
     and ((other.member_id<>m.id and lower(regexp_replace(trim(other.display_name),'[[:space:]]+',' ','g'))
       =lower(regexp_replace(trim(pp.display_name),'[[:space:]]+',' ','g')))
       or position(lower(regexp_replace(trim(other.display_name),'[[:space:]]+','','g'))
         in lower(regexp_replace(c.name||' '||s.title,'[[:space:]]+','','g')))>0)
   ))`;
