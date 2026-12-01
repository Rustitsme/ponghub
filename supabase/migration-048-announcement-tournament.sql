begin;

alter table public.announcements
  add column if not exists tournament_id uuid references public.tournaments(id) on delete set null;

create index if not exists announcements_tournament_idx
  on public.announcements(tournament_id) where tournament_id is not null;

alter policy ann_insert on public.announcements
  with check (
    public.is_club_admin(club_id)
    and created_by = auth.uid()
    and (
      tournament_id is null
      or exists (
        select 1
        from public.tournaments t
        where t.id = announcements.tournament_id
          and t.club_id = announcements.club_id
          and t.status = 'open'
          and t.is_test is not distinct from announcements.is_test
      )
    )
  );

commit;
