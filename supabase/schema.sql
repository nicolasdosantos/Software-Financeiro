-- Rode este arquivo no SQL Editor do Supabase.
-- Ele assume que voce JA TEM as tabelas public.transactions e public.profiles/perfil.
--
-- A tabela public.transactions precisa ter, no minimo, as colunas usadas pelo app:
-- id, user_id, type, amount, description, category, date, notes.
-- Se os nomes forem diferentes no seu Supabase, me manda o print/DDL que eu adapto o FinanceContext.

create extension if not exists pgcrypto;

create table if not exists public.categories (
  id text not null default gen_random_uuid()::text,
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  icon text not null default '📦',
  color text not null default '#94a3b8',
  type text not null default 'custom' check (type in ('default', 'custom')),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  primary key (user_id, id)
);

create table if not exists public.goals (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  title text not null,
  description text,
  target numeric(12, 2) not null check (target > 0),
  current numeric(12, 2) not null default 0 check (current >= 0),
  deadline date not null,
  color text not null default '#204bca',
  icon text not null default '🎯',
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.investments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  type text not null,
  invested numeric(12, 2) not null check (invested >= 0),
  current_value numeric(12, 2) not null check (current_value >= 0),
  start_date date not null,
  institution text,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now()
);

create table if not exists public.budgets (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  category_id text not null,
  limit_amount numeric(12, 2) not null default 0 check (limit_amount >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (user_id, category_id),
  foreign key (user_id, category_id) references public.categories(user_id, id) on delete cascade
);

create or replace function public.set_updated_at()
returns trigger
language plpgsql
as $$
begin
  new.updated_at = now();
  return new;
end;
$$;

drop trigger if exists set_categories_updated_at on public.categories;
create trigger set_categories_updated_at
before update on public.categories
for each row execute function public.set_updated_at();

drop trigger if exists set_goals_updated_at on public.goals;
create trigger set_goals_updated_at
before update on public.goals
for each row execute function public.set_updated_at();

drop trigger if exists set_investments_updated_at on public.investments;
create trigger set_investments_updated_at
before update on public.investments
for each row execute function public.set_updated_at();

drop trigger if exists set_budgets_updated_at on public.budgets;
create trigger set_budgets_updated_at
before update on public.budgets
for each row execute function public.set_updated_at();

alter table public.categories enable row level security;
alter table public.goals enable row level security;
alter table public.investments enable row level security;
alter table public.budgets enable row level security;

drop policy if exists "Users can manage own categories" on public.categories;
create policy "Users can manage own categories"
on public.categories
for all
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

drop policy if exists "Users can manage own goals" on public.goals;
create policy "Users can manage own goals"
on public.goals
for all
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

drop policy if exists "Users can manage own investments" on public.investments;
create policy "Users can manage own investments"
on public.investments
for all
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

drop policy if exists "Users can manage own budgets" on public.budgets;
create policy "Users can manage own budgets"
on public.budgets
for all
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create index if not exists categories_user_name_idx on public.categories(user_id, name);

-- Impede duas categorias com o mesmo nome para o mesmo usuário. Também é a
-- trava que resolve a race condition de criação das categorias padrão: se
-- duas abas tentarem criar as 11 categorias padrão ao mesmo tempo para um
-- usuário novo, a segunda leva erro de violação de unicidade em vez de
-- duplicar tudo (ver ensureDefaultCategories em FinanceContext.tsx).
-- ATENÇÃO: se você já tiver categorias duplicadas (mesmo nome) para o mesmo
-- usuário, este comando falha — nesse caso seria preciso limpar as
-- duplicatas antes de rodar esta linha.
create unique index if not exists categories_user_name_unique_idx on public.categories(user_id, name);
create index if not exists goals_user_deadline_idx on public.goals(user_id, deadline);
create index if not exists investments_user_start_date_idx on public.investments(user_id, start_date desc);
create index if not exists budgets_user_category_idx on public.budgets(user_id, category_id);

-- IMPORTANTE: transactions e a tabela mais sensivel do sistema (valores, descricoes,
-- categorias e notas financeiras de cada usuario). Sem RLS habilitado aqui, o filtro
-- por user_id feito no frontend (FinanceContext.tsx) e apenas cosmetico: qualquer
-- cliente HTTP que fale direto com a API REST do Supabase pode ler/editar/apagar
-- transacoes de QUALQUER usuario. Rode este bloco antes de usar dados reais.
alter table public.transactions enable row level security;

drop policy if exists "Users can manage own transactions" on public.transactions;
drop policy if exists "select_own_transactions" on public.transactions;
drop policy if exists "insert_own_transactions" on public.transactions;
drop policy if exists "update_own_transactions" on public.transactions;
drop policy if exists "delete_own_transactions" on public.transactions;

create policy "select_own_transactions"
on public.transactions
for select
using (auth.uid() = user_id);

create policy "insert_own_transactions"
on public.transactions
for insert
with check (auth.uid() = user_id);

create policy "update_own_transactions"
on public.transactions
for update
using (auth.uid() = user_id)
with check (auth.uid() = user_id);

create policy "delete_own_transactions"
on public.transactions
for delete
using (auth.uid() = user_id);

create index if not exists transactions_user_date_idx on public.transactions(user_id, date desc);

-- ============================================================================
-- MIGRAÇÃO: orçamento por mês (rode este bloco mesmo se o resto do arquivo já
-- foi aplicado antes — é seguro rodar de novo, todos os comandos são
-- idempotentes). Sem isso, a tela de Planejamento não funciona: o código do
-- app já espera a coluna "month" existir na tabela budgets.
--
-- Antes, um limite de orçamento por categoria valia para sempre, em todos os
-- meses — não dava para, por exemplo, ter um limite maior em dezembro sem
-- mudar o limite do ano inteiro. Agora cada linha de budgets tem um "month":
--   month = ''        -> limite PADRÃO, vale em qualquer mês sem override
--   month = 'YYYY-MM' -> limite só daquele mês, tem prioridade sobre o padrão
-- Os limites já cadastrados viram automaticamente o padrão (month = '').
-- ============================================================================

alter table public.budgets add column if not exists month text not null default '';

-- A unique constraint antiga era só (user_id, category_id) — précisa sair
-- para permitir uma linha "padrão" (month = '') e, opcionalmente, uma linha
-- por mês específico para a mesma categoria. O nome exato da constraint
-- gerada pelo Postgres pode variar, então este bloco encontra e remove
-- qualquer unique constraint em (user_id, category_id) na tabela budgets,
-- em vez de assumir um nome fixo.
do $$
declare
  found_constraint text;
begin
  select c.conname into found_constraint
  from pg_constraint c
  where c.conrelid = 'public.budgets'::regclass
    and c.contype = 'u'
    and pg_get_constraintdef(c.oid) = 'UNIQUE (user_id, category_id)';

  if found_constraint is not null then
    execute format('alter table public.budgets drop constraint %I', found_constraint);
  end if;
end $$;

drop index if exists budgets_user_category_idx;

alter table public.budgets drop constraint if exists budgets_user_category_month_unique;
alter table public.budgets add constraint budgets_user_category_month_unique unique (user_id, category_id, month);

create index if not exists budgets_user_category_month_idx on public.budgets(user_id, category_id, month);

-- ============================================================================
-- CORREÇÃO DE SEGURANÇA (2026-09-10): public.profiles e as funções auxiliares
-- não são criadas por este arquivo (profiles veio do template padrão de Auth
-- do Supabase, de antes deste schema.sql existir) — mas as correções abaixo
-- são registradas aqui pra ficar documentado no repositório. Já aplicadas
-- direto no projeto via MCP do Supabase, com aprovação prévia.
--
-- profiles estava com policies cadastradas (select/insert/update, todas
-- auth.uid() = id) mas RLS DESLIGADO — ou seja, as policies nunca valiam de
-- verdade: qualquer requisição com a anon key conseguia ler/escrever
-- qualquer linha. O app não usa essa tabela em nenhum lugar do código (usa
-- user_metadata do Auth em vez dela), e o trigger que a popula no cadastro
-- (handle_new_user, SECURITY DEFINER) contorna RLS — então habilitar RLS não
-- teve nenhum efeito colateral.
-- ============================================================================

alter table public.profiles enable row level security;

-- A policy de UPDATE só tinha USING, sem WITH CHECK — um UPDATE poderia em
-- teoria reatribuir o "id" da linha pra outro valor sem validação no que é
-- de fato gravado.
drop policy if exists "Users can update their own profile" on public.profiles;
create policy "Users can update their own profile"
on public.profiles
for update
using (auth.uid() = id)
with check (auth.uid() = id);

-- Proteção padrão contra search_path hijacking. Seguro aqui: as duas funções
-- já qualificam tudo que usam (set_updated_at só mexe em campos do próprio
-- registro; handle_new_user referencia public.profiles com schema explícito,
-- e now()/insert são resolvidos via pg_catalog, sempre pesquisado independente
-- do search_path) — nenhuma mudança de comportamento.
alter function public.set_updated_at() set search_path = '';
alter function public.handle_new_user() set search_path = '';

-- ============================================================================
-- MIGRAÇÃO: transações recorrentes e parceladas
-- ============================================================================

-- "Molde" de uma transação recorrente/parcelada. Cada linha aqui gera uma ou
-- mais linhas reais em public.transactions (ligadas via transactions.recurring_id).
-- installments_total NULL = recorrente indefinida (ex: aluguel, assinatura);
-- installments_total = N = parcelado em N vezes (ex: compra em 3x) — nesse
-- caso as N transações já são geradas de uma vez na criação.
-- last_generated_date guarda a data da última ocorrência já criada, pra saber
-- até onde já foi gerado sem precisar recalcular contando linhas.
create table if not exists public.recurring_transactions (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  type text not null check (type in ('income', 'expense')),
  amount numeric(12, 2) not null check (amount > 0),
  description text not null,
  category_id text not null,
  notes text,
  start_date date not null,
  installments_total int check (installments_total is null or installments_total > 1),
  last_generated_date date not null,
  active boolean not null default true,
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  foreign key (user_id, category_id) references public.categories(user_id, id) on delete cascade
);

drop trigger if exists set_recurring_transactions_updated_at on public.recurring_transactions;
create trigger set_recurring_transactions_updated_at
before update on public.recurring_transactions
for each row execute function public.set_updated_at();

alter table public.recurring_transactions enable row level security;

drop policy if exists "Users can manage own recurring transactions" on public.recurring_transactions;
create policy "Users can manage own recurring transactions"
on public.recurring_transactions
for all
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

create index if not exists recurring_transactions_user_active_idx on public.recurring_transactions(user_id, active);

-- Liga uma transação real à série que a gerou (null = transação avulsa,
-- comportamento de sempre). on delete set null: cancelar/apagar a série
-- não apaga o histórico de transações já geradas, só para de gerar novas.
alter table public.transactions add column if not exists recurring_id uuid references public.recurring_transactions(id) on delete set null;
alter table public.transactions add column if not exists installment_number int;

create index if not exists transactions_recurring_id_idx on public.transactions(recurring_id);

-- ============================================================================
-- MIGRAÇÃO: dividir uma transação entre várias categorias
-- ============================================================================

-- Liga as "partes" de uma transação dividida entre categorias (ex: compra de
-- mercado com item de limpeza e comida). Cada parte continua sendo uma linha
-- normal em transactions, com sua própria categoria/valor — não muda em nada
-- a lógica de orçamento/relatórios/gráficos, que já soma por t.category.
-- null = transação avulsa, comportamento de sempre.
alter table public.transactions add column if not exists split_group_id uuid;

create index if not exists transactions_split_group_idx on public.transactions(user_id, split_group_id) where split_group_id is not null;

-- ============================================================================
-- MIGRAÇÃO: revogar EXECUTE direto de handle_new_user() (segurança)
-- ============================================================================

-- Advisor de segurança do Supabase apontava que handle_new_user() — o
-- trigger que cria a linha em public.profiles quando um usuário se cadastra
-- (auth.users) — podia ser chamado diretamente via API REST
-- (/rest/v1/rpc/handle_new_user) por qualquer visitante (anon) ou usuário
-- logado, já que é SECURITY DEFINER e não tinha o EXECUTE revogado dos
-- papéis padrão. Na prática não é explorável (é uma função `returns
-- trigger`, que usa `new.id`/`new.email` — só existem em contexto de
-- trigger, então uma chamada direta sempre falha com erro do Postgres:
-- "trigger functions can only be called as triggers"), mas não há motivo
-- pra deixar essa permissão exposta. Revogar o EXECUTE não afeta o
-- trigger em si — o Postgres executa triggers com o privilégio do dono da
-- função, não do papel que disparou o evento (insert em auth.users).
revoke execute on function public.handle_new_user() from public, anon, authenticated;

-- ============================================================================
-- MIGRAÇÃO: restringir políticas de RLS ao papel authenticated (segurança)
-- ============================================================================

-- Todas as políticas de RLS deste projeto já eram seguras (sempre exigem
-- auth.uid() = user_id, e auth.uid() é null para requisições anônimas — uma
-- linha nunca "vaza" pra quem não está logado). Mas até aqui elas estavam
-- registradas pra valer pro papel `public` (ou seja, também `anon`) em vez
-- de restritas explicitamente a `authenticated`. Isso não é explorável (a
-- checagem de dono já bloqueia anon), mas escopar pra `authenticated` é a
-- prática recomendada pela própria Supabase — uma camada extra de defesa em
-- profundidade, caso algum dia uma política seja editada e a checagem de
-- dono acabe removida/quebrada por engano.
alter policy "Users can manage own budgets" on public.budgets to authenticated;
alter policy "Users can manage own categories" on public.categories to authenticated;
alter policy "Users can manage own goals" on public.goals to authenticated;
alter policy "Users can manage own investments" on public.investments to authenticated;
alter policy "Users can insert their own profile" on public.profiles to authenticated;
alter policy "Users can update their own profile" on public.profiles to authenticated;
alter policy "Users can view their own profile" on public.profiles to authenticated;
alter policy "Users can manage own recurring transactions" on public.recurring_transactions to authenticated;
alter policy "select_own_transactions" on public.transactions to authenticated;
alter policy "insert_own_transactions" on public.transactions to authenticated;
alter policy "update_own_transactions" on public.transactions to authenticated;
alter policy "delete_own_transactions" on public.transactions to authenticated;

-- ============================================================================
-- MIGRAÇÃO: (select auth.uid()) nas políticas de RLS (performance)
-- ============================================================================

-- Advisor de performance do Supabase (auth_rls_initplan): auth.uid() "cru"
-- numa política de RLS é reavaliado pelo Postgres uma vez POR LINHA lida —
-- em vez de uma vez só por consulta. Envolver em (select auth.uid()) permite
-- o planner tratar como um valor estável (initplan), avaliado uma única vez.
-- Mesma regra de dono, resultado idêntico — só evita trabalho repetido à
-- toa conforme o volume de linhas cresce. recurring_transactions já usava
-- esse padrão desde que a tabela foi criada; as outras 11 políticas
-- (profiles, budgets, categories, goals, investments, transactions) não.
alter policy "Users can manage own budgets" on public.budgets
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

alter policy "Users can manage own categories" on public.categories
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

alter policy "Users can manage own goals" on public.goals
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

alter policy "Users can manage own investments" on public.investments
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

alter policy "Users can insert their own profile" on public.profiles
  with check ((select auth.uid()) = id);

alter policy "Users can update their own profile" on public.profiles
  using ((select auth.uid()) = id)
  with check ((select auth.uid()) = id);

alter policy "Users can view their own profile" on public.profiles
  using ((select auth.uid()) = id);

alter policy "delete_own_transactions" on public.transactions
  using ((select auth.uid()) = user_id);

alter policy "insert_own_transactions" on public.transactions
  with check ((select auth.uid()) = user_id);

alter policy "select_own_transactions" on public.transactions
  using ((select auth.uid()) = user_id);

alter policy "update_own_transactions" on public.transactions
  using ((select auth.uid()) = user_id)
  with check ((select auth.uid()) = user_id);

-- ============================================================================
-- MIGRAÇÃO: índice cobrindo a FK de recurring_transactions (performance)
-- ============================================================================

-- Advisor de performance (unindexed_foreign_keys): a FK
-- recurring_transactions_user_id_category_id_fkey (user_id, category_id) ->
-- categories(user_id, id) não tinha índice cobrindo ela — toda vez que uma
-- categoria é apagada, o Postgres precisa varrer recurring_transactions
-- inteira pra decidir o que cascatear (ON DELETE CASCADE), em vez de usar
-- um índice.
create index if not exists recurring_transactions_user_category_idx on public.recurring_transactions(user_id, category_id);

-- ============================================================================
-- MIGRAÇÃO: colunas que o app já usa mas não estavam registradas aqui
-- ============================================================================

-- Estas duas colunas já existem no banco de produção (foram criadas direto
-- no Supabase junto com as features de acúmulo de sobra e de compra
-- dividida), mas nunca tinham entrado neste arquivo. Sem elas, um banco novo
-- montado só a partir do schema.sql quebraria o carregamento de orçamentos
-- e a criação de compras divididas. "if not exists" = seguro rodar de novo
-- num banco que já tem as colunas.

-- "YYYY-MM" a partir do qual a sobra do orçamento acumula pro mês seguinte;
-- null = acúmulo desligado. Só é usada na linha padrão (month = '').
alter table public.budgets add column if not exists rollover_since text;

-- Categoria "guarda-chuva" de uma compra dividida, igual em todas as partes
-- do grupo (split_group_id); null = sem categoria principal.
alter table public.transactions add column if not exists split_main_category text;

-- ============================================================================
-- MIGRAÇÃO: forma de pagamento (Pix, crédito, débito, dinheiro...)
-- ============================================================================

-- Como cada transação foi paga. null = "não informado" — é o valor de todas
-- as transações que já existiam antes desta coluna, então nada do que já
-- está lançado muda e o app antigo continua funcionando normalmente mesmo
-- com a coluna já criada (ele simplesmente não lê nem grava esse campo).
--   pix      -> Pix
--   credit   -> cartão de crédito (inclui "Pix no crédito": o dinheiro só
--               sai quando a fatura é paga, então conta como crédito)
--   debit    -> cartão de débito
--   cash     -> dinheiro
--   boleto   -> boleto
--   transfer -> transferência (TED/DOC)
alter table public.transactions add column if not exists payment_method text;

alter table public.transactions drop constraint if exists transactions_payment_method_check;
alter table public.transactions add constraint transactions_payment_method_check
  check (payment_method is null or payment_method in ('pix', 'credit', 'debit', 'cash', 'boleto', 'transfer'));

-- A série recorrente/parcelada guarda a forma de pagamento pra repassar a
-- cada ocorrência que gerar (ex: assinatura sempre no crédito).
alter table public.recurring_transactions add column if not exists payment_method text;

alter table public.recurring_transactions drop constraint if exists recurring_transactions_payment_method_check;
alter table public.recurring_transactions add constraint recurring_transactions_payment_method_check
  check (payment_method is null or payment_method in ('pix', 'credit', 'debit', 'cash', 'boleto', 'transfer'));

-- ============================================================================
-- MIGRAÇÃO: cartões de crédito, faturas e pagamentos de fatura
-- ============================================================================

-- Um cartão de crédito do usuário. A fatura de cada compra é calculada a
-- partir de closing_day (dia em que a fatura fecha) e due_day (dia em que
-- vence) — ver src/lib/cards.ts. limit_amount é opcional (só pra mostrar
-- "limite usado").
create table if not exists public.cards (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  name text not null,
  color text not null default '#8b5cf6',
  limit_amount numeric(12, 2) check (limit_amount is null or limit_amount >= 0),
  closing_day int not null check (closing_day between 1 and 31),
  due_day int not null check (due_day between 1 and 31),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  -- Alvo das FKs compostas abaixo: garante que uma transação/pagamento só
  -- consegue apontar pra um cartão do PRÓPRIO usuário (mesmo padrão de
  -- categories/budgets), não pra um id de cartão de outra pessoa.
  unique (user_id, id)
);

drop trigger if exists set_cards_updated_at on public.cards;
create trigger set_cards_updated_at
before update on public.cards
for each row execute function public.set_updated_at();

alter table public.cards enable row level security;

drop policy if exists "Users can manage own cards" on public.cards;
create policy "Users can manage own cards"
on public.cards
for all
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

-- Pagamentos de fatura. Uma fatura pode ter mais de um pagamento (ex: um
-- Pix antecipado no meio do mês + o resto no vencimento) — a fatura conta
-- como paga quando a soma dos pagamentos cobre o total. Pagamento de fatura
-- NÃO é uma transação: as compras já foram contadas uma a uma como despesa,
-- e lançar o pagamento como despesa também contaria tudo em dobro.
create table if not exists public.card_invoice_payments (
  id uuid primary key default gen_random_uuid(),
  user_id uuid not null references auth.users(id) on delete cascade,
  card_id uuid not null,
  invoice_month text not null check (invoice_month ~ '^\d{4}-\d{2}$'),
  amount numeric(12, 2) not null check (amount > 0),
  paid_at date not null,
  notes text,
  created_at timestamptz not null default now(),
  foreign key (user_id, card_id) references public.cards(user_id, id) on delete cascade
);

alter table public.card_invoice_payments enable row level security;

drop policy if exists "Users can manage own card invoice payments" on public.card_invoice_payments;
create policy "Users can manage own card invoice payments"
on public.card_invoice_payments
for all
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

create index if not exists card_invoice_payments_user_card_month_idx
  on public.card_invoice_payments(user_id, card_id, invoice_month);

-- Em qual cartão a compra foi feita e em qual fatura ("YYYY-MM" do mês de
-- VENCIMENTO, igual os bancos chamam: "fatura de dezembro" vence em
-- dezembro) ela entra. invoice_month é gravado na hora de salvar (calculado
-- pelo dia de fechamento, mas editável), pra uma compra não "mudar de
-- fatura" sozinha se o usuário trocar o dia de fechamento do cartão depois.
-- Apagar o cartão não apaga as compras: só desliga elas do cartão
-- (on delete set null (card_id) — só essa coluna, user_id fica).
alter table public.transactions add column if not exists card_id uuid;
alter table public.transactions add column if not exists invoice_month text;

alter table public.transactions drop constraint if exists transactions_card_fkey;
alter table public.transactions add constraint transactions_card_fkey
  foreign key (user_id, card_id) references public.cards(user_id, id) on delete set null (card_id);

alter table public.transactions drop constraint if exists transactions_invoice_month_check;
alter table public.transactions add constraint transactions_invoice_month_check
  check (invoice_month is null or invoice_month ~ '^\d{4}-\d{2}$');

create index if not exists transactions_card_invoice_idx
  on public.transactions(user_id, card_id, invoice_month) where card_id is not null;

-- A série recorrente/parcelada guarda o cartão pra cada ocorrência gerada
-- (ex: assinatura sempre no mesmo cartão) cair na fatura certa.
alter table public.recurring_transactions add column if not exists card_id uuid;

alter table public.recurring_transactions drop constraint if exists recurring_transactions_card_fkey;
alter table public.recurring_transactions add constraint recurring_transactions_card_fkey
  foreign key (user_id, card_id) references public.cards(user_id, id) on delete set null (card_id);

create index if not exists recurring_transactions_user_card_idx
  on public.recurring_transactions(user_id, card_id) where card_id is not null;

-- ============================================================================
-- MIGRAÇÃO: memória da importação de extrato
-- ============================================================================

-- Nome do estabelecimento como veio do banco ("Manoel Marcos Rodrig"), já
-- limpo. É por ele que a importação reconhece o mesmo lugar no próximo
-- extrato e repete o nome/categoria que o usuário deu ("Salgado almoço",
-- Alimentação). null = transação lançada à mão.
alter table public.transactions add column if not exists bank_description text;

-- "Impressões digitais" das linhas do extrato que esta transação representa
-- (data|tipo|centavos|estabelecimento). Normalmente uma; mais de uma quando
-- um reembolso foi abatido dela (a compra + o Pix do amigo). É o que impede
-- importar a mesma linha duas vezes mesmo depois do valor mudar.
alter table public.transactions add column if not exists import_refs text[];

create index if not exists transactions_import_refs_idx
  on public.transactions using gin (import_refs) where import_refs is not null;

-- ============================================================================
-- MIGRAÇÃO: linhas de extrato já tratadas (estorno total)
-- ============================================================================

-- Impressões digitais de linhas de extrato que foram tratadas SEM virar
-- transação — hoje, a compra e o estorno total que se anulam (nenhum dos
-- dois fica gravado). Sem isso, reimportar o mesmo extrato traria os dois de
-- volta. Mesma "impressão digital" de transactions.import_refs.
create table if not exists public.import_handled_refs (
  user_id uuid not null references auth.users(id) on delete cascade,
  ref text not null,
  reason text not null check (reason in ('refund')),
  created_at timestamptz not null default now(),
  primary key (user_id, ref)
);

alter table public.import_handled_refs enable row level security;

drop policy if exists "Users can manage own import handled refs" on public.import_handled_refs;
create policy "Users can manage own import handled refs"
on public.import_handled_refs
for all
to authenticated
using ((select auth.uid()) = user_id)
with check ((select auth.uid()) = user_id);

-- ============================================================================
-- MIGRAÇÃO: transferência entre contas próprias
-- ============================================================================

-- Transferência entre contas do próprio usuário (Pix pra si mesmo, aplicação/
-- resgate na poupança) também é tratada sem virar transação — não é gasto
-- nem ganho. Mesmo mecanismo do estorno total.
alter table public.import_handled_refs drop constraint if exists import_handled_refs_reason_check;
alter table public.import_handled_refs add constraint import_handled_refs_reason_check
  check (reason in ('refund', 'transfer'));

-- Faz a API do Supabase enxergar as tabelas/colunas novas na hora.
notify pgrst, 'reload schema';

-- ============================================================================
-- MIGRAÇÃO: impedir ocorrência recorrente duplicada (mesma série, mesma data)
-- ============================================================================

-- O catch-up das recorrências roda no navegador, ao abrir o app. Com duas
-- abas ou dois aparelhos abrindo ao mesmo tempo, os dois geravam as mesmas
-- ocorrências e o aluguel/assinatura do mês aparecia em dobro. Com esta
-- constraint, a segunda tentativa é ignorada (o app faz upsert com
-- ignoreDuplicates em (recurring_id, date) — ver insertRecurringOccurrences
-- em FinanceContext.tsx).
--
-- Transações avulsas (recurring_id null) não são afetadas: numa constraint
-- unique, NULLs nunca são iguais entre si.
--
-- ANTES de rodar, confira se já existem duplicatas (deve voltar 0 linhas);
-- se voltar alguma, a constraint falha e as repetidas precisam ser apagadas
-- antes (mantendo uma de cada):
--   select recurring_id, date, count(*)
--   from public.transactions
--   where recurring_id is not null
--   group by recurring_id, date
--   having count(*) > 1;
alter table public.transactions drop constraint if exists transactions_recurring_date_unique;
alter table public.transactions add constraint transactions_recurring_date_unique unique (recurring_id, date);

notify pgrst, 'reload schema';
