import { supabase } from '../lib/supabase';
import type { CategoriaDiaria, CategoriaDiariaHistorico, RegistroDiario, CategoriaComRegistroDiario } from '../types/database.types';
import { getLocalYearMonth, getMesAnoAnteriorHelper } from './gastosFixos';

export function getCurrentYearMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function isCategoriaVigenteNoMes(cat: CategoriaDiaria, mesAno: string): boolean {
  const startMonth = cat.mes_ano_inicio || getLocalYearMonth(cat.created_at);
  const startsOnOrBefore = !startMonth || startMonth <= mesAno;
  const endsOnOrAfter = !cat.mes_ano_fim || cat.mes_ano_fim >= mesAno;
  return startsOnOrBefore && endsOnOrAfter;
}

export function resolveCategoriaParaMes(
  cat: CategoriaDiaria,
  historico: CategoriaDiariaHistorico[],
  mesAno: string
): CategoriaDiaria | null {
  if (!isCategoriaVigenteNoMes(cat, mesAno)) return null;

  const versao = historico
    .filter(h => h.id_categoria === cat.id && h.mes_ano_inicio <= mesAno)
    .sort((a, b) => b.mes_ano_inicio.localeCompare(a.mes_ano_inicio))[0];

  return {
    ...cat,
    nome: versao ? versao.nome : cat.nome,
    limite_mensal: versao ? Number(versao.limite_mensal) : Number(cat.limite_mensal)
  };
}

export function resolveCategoriasParaMes(
  categorias: CategoriaDiaria[],
  historico: CategoriaDiariaHistorico[],
  mesAno: string
): CategoriaDiaria[] {
  return categorias
    .map(cat => resolveCategoriaParaMes(cat, historico, mesAno))
    .filter((c): c is CategoriaDiaria => c !== null)
    .sort((a, b) => a.nome.localeCompare(b.nome));
}

export function resolveNomeCategoriaParaMes(
  cat: CategoriaDiaria,
  historico: CategoriaDiariaHistorico[],
  mesAno: string
): string {
  const versao = historico
    .filter(h => h.id_categoria === cat.id && h.mes_ano_inicio <= mesAno)
    .sort((a, b) => b.mes_ano_inicio.localeCompare(a.mes_ano_inicio))[0];
  return versao ? versao.nome : cat.nome;
}

export const gastosDiariosService = {
  // Busca todas as categorias e seu histórico de alterações por mês
  async fetchCategoriasComHistorico(): Promise<{
    categorias: CategoriaDiaria[];
    historico: CategoriaDiariaHistorico[];
  }> {
    const [{ data: categorias, error: errCat }, { data: historico, error: errHist }] = await Promise.all([
      supabase.from('categorias_diarias').select('*').order('nome', { ascending: true }),
      supabase.from('categorias_diarias_historico').select('*').order('mes_ano_inicio', { ascending: true })
    ]);

    if (errCat) throw errCat;
    if (errHist) throw errHist;

    return {
      categorias: (categorias || []) as CategoriaDiaria[],
      historico: (historico || []) as CategoriaDiariaHistorico[]
    };
  },

  // Busca as categorias vigentes no mês da data informada e seus registros para a data (YYYY-MM-DD)
  async fetchCategoriasComRegistroDia(dataIso: string): Promise<CategoriaComRegistroDiario[]> {
    const mesAno = dataIso.substring(0, 7);
    const { categorias: allCats, historico } = await this.fetchCategoriasComHistorico();
    const categorias = resolveCategoriasParaMes(allCats, historico, mesAno);

    if (categorias.length === 0) return [];

    const { data: registros, error: errReg } = await supabase
      .from('registros_diarios')
      .select('*')
      .in('id_categoria', categorias.map(c => c.id))
      .eq('data', dataIso);

    if (errReg) throw errReg;

    return categorias.map(cat => ({
      ...cat,
      registros_hoje: registros?.filter(r => r.id_categoria === cat.id) || []
    }));
  },

  // Busca APENAS as categorias vigentes no mês informado (sem os registros)
  async fetchCategorias(mesAno?: string): Promise<CategoriaDiaria[]> {
    const targetMesAno = mesAno || getCurrentYearMonth();
    const { categorias, historico } = await this.fetchCategoriasComHistorico();
    return resolveCategoriasParaMes(categorias, historico, targetMesAno);
  },

  // Busca todos os registros de todas as categorias de um determinado ano
  async fetchRegistrosDoAno(year: number): Promise<RegistroDiario[]> {
    const { data, error } = await supabase
      .from('registros_diarios')
      .select('*')
      .gte('data', `${year}-01-01`)
      .lte('data', `${year}-12-31`);

    if (error) throw error;
    return data || [];
  },

  // Busca TODOS os registros de todas as categorias do mês (ex: 2026-05)
  async fetchRegistrosDoMes(mesAno: string): Promise<RegistroDiario[]> {
    const [year, month] = mesAno.split('-').map(Number);
    const lastDay = new Date(year, month, 0).getDate();
    
    const start = `${mesAno}-01`;
    const end = `${mesAno}-${String(lastDay).padStart(2, '0')}`;

    const { data, error } = await supabase
      .from('registros_diarios')
      .select('*')
      .gte('data', start)
      .lte('data', end);

    if (error) throw error;
    return data || [];
  },

  // Cria uma nova Categoria válida a partir do mês informado
  async addCategoria(nome: string, limite_mensal: number, mesAnoInicio?: string): Promise<CategoriaDiaria> {
    const mesInicio = mesAnoInicio || getCurrentYearMonth();
    const { data, error } = await supabase
      .from('categorias_diarias')
      .insert([{ nome, limite_mensal, mes_ano_inicio: mesInicio, mes_ano_fim: null }])
      .select()
      .single();

    if (error) throw error;

    const { error: errHist } = await supabase
      .from('categorias_diarias_historico')
      .upsert(
        [{ id_categoria: data.id, mes_ano_inicio: mesInicio, nome, limite_mensal }],
        { onConflict: 'id_categoria,mes_ano_inicio' }
      );

    if (errHist) throw errHist;
    return data;
  },

  // Edita uma Categoria apenas a partir do mês informado (preservando os meses anteriores)
  async updateCategoria(id: string, nome: string, limite_mensal: number, aPartirDeMesAno?: string): Promise<void> {
    const mesRef = aPartirDeMesAno || getCurrentYearMonth();

    const [{ data: cat, error: errCat }, { data: histList, error: errHist }] = await Promise.all([
      supabase.from('categorias_diarias').select('*').eq('id', id).maybeSingle(),
      supabase.from('categorias_diarias_historico').select('*').eq('id_categoria', id)
    ]);

    if (errCat) throw errCat;
    if (errHist) throw errHist;

    // Garante que a versão inicial exista no histórico antes de registrar a alteração em mesRef
    if (cat) {
      const startMonth = cat.mes_ano_inicio || getLocalYearMonth(cat.created_at) || mesRef;
      const hasStartEntry = (histList || []).some(h => h.mes_ano_inicio <= startMonth);
      if (!hasStartEntry && startMonth < mesRef) {
        const { error: errSeed } = await supabase
          .from('categorias_diarias_historico')
          .upsert(
            [{
              id_categoria: id,
              mes_ano_inicio: startMonth,
              nome: cat.nome,
              limite_mensal: Number(cat.limite_mensal)
            }],
            { onConflict: 'id_categoria,mes_ano_inicio' }
          );
        if (errSeed) throw errSeed;
      }
    }

    // Remove eventuais alterações futuras para que a edição passe a valer de mesRef para frente
    const { error: errDelFuture } = await supabase
      .from('categorias_diarias_historico')
      .delete()
      .eq('id_categoria', id)
      .gt('mes_ano_inicio', mesRef);
    if (errDelFuture) throw errDelFuture;

    // Registra/atualiza a versão vigente a partir de mesRef
    const { error: errUpsert } = await supabase
      .from('categorias_diarias_historico')
      .upsert(
        [{ id_categoria: id, mes_ano_inicio: mesRef, nome, limite_mensal }],
        { onConflict: 'id_categoria,mes_ano_inicio' }
      );
    if (errUpsert) throw errUpsert;

    // Mantém a tabela principal sincronizada com a versão mais recente
    const { error } = await supabase
      .from('categorias_diarias')
      .update({ nome, limite_mensal })
      .eq('id', id);
    if (error) throw error;
  },

  // Encerra uma Categoria a partir do mês informado (mantendo histórico dos meses anteriores) ou exclui caso tenha iniciado no próprio mês
  async deleteCategoria(id: string, aPartirDeMesAno?: string): Promise<void> {
    const mesRef = aPartirDeMesAno || getCurrentYearMonth();

    const [{ data: cat, error: errCat }, { data: regsAnteriores, error: errRegs }] = await Promise.all([
      supabase.from('categorias_diarias').select('*').eq('id', id).maybeSingle(),
      supabase.from('registros_diarios').select('id_registro').eq('id_categoria', id).lt('data', `${mesRef}-01`).limit(1)
    ]);

    if (errCat) throw errCat;
    if (errRegs) throw errRegs;

    const startMonth = cat?.mes_ano_inicio || (cat?.created_at ? getLocalYearMonth(cat.created_at) : '');
    const existedBefore = (startMonth && startMonth < mesRef) || (regsAnteriores && regsAnteriores.length > 0);

    if (existedBefore) {
      const mesFim = getMesAnoAnteriorHelper(mesRef);

      // Remove lançamentos diários deste mês em diante
      const { error: errDelRegs } = await supabase
        .from('registros_diarios')
        .delete()
        .eq('id_categoria', id)
        .gte('data', `${mesRef}-01`);
      if (errDelRegs) throw errDelRegs;

      // Remove versões de histórico deste mês em diante
      const { error: errDelHist } = await supabase
        .from('categorias_diarias_historico')
        .delete()
        .eq('id_categoria', id)
        .gte('mes_ano_inicio', mesRef);
      if (errDelHist) throw errDelHist;

      // Encerra a vigência no mês imediatamente anterior
      const { error: errUpd } = await supabase
        .from('categorias_diarias')
        .update({ mes_ano_fim: mesFim })
        .eq('id', id);
      if (errUpd) throw errUpd;
      return;
    }

    const { error } = await supabase
      .from('categorias_diarias')
      .delete()
      .eq('id', id);
    if (error) throw error;
  },

  // Adiciona um lançamento individual no dia para a categoria (ou pontual sem categoria se for null)
  async addRegistroDiario(id_categoria: string | null, dataIso: string, valor_gasto: number, descricao: string): Promise<RegistroDiario> {
    const { data, error } = await supabase
      .from('registros_diarios')
      .insert([{ id_categoria, data: dataIso, valor_gasto, descricao }])
      .select()
      .single();
    if (error) throw error;
    return data;
  },

  // Busca lançamentos pontuais sem categoria para o dia
  async fetchRegistrosPontuaisDia(dataIso: string): Promise<RegistroDiario[]> {
    const { data, error } = await supabase
      .from('registros_diarios')
      .select('*')
      .is('id_categoria', null)
      .eq('data', dataIso);

    if (error) throw error;
    return data || [];
  },

  // Edita um lançamento individual
  async updateRegistroDiario(id_registro: string, valor_gasto: number, descricao: string, data?: string): Promise<void> {
    const payload: Record<string, any> = { valor_gasto, descricao };
    if (data) payload.data = data;
    const { error } = await supabase
      .from('registros_diarios')
      .update(payload)
      .eq('id_registro', id_registro);
    if (error) throw error;
  },

  // Remove um lançamento individual do dia
  async deleteRegistroDiario(id_registro: string): Promise<void> {
    const { error } = await supabase
      .from('registros_diarios')
      .delete()
      .eq('id_registro', id_registro);
    if (error) throw error;
  },

  // Botão Pânico: Zera todas as categorias que ainda não têm NENHUM registro naquele dia
  async zerarDiaInteiro(categorias: CategoriaComRegistroDiario[], dataIso: string): Promise<void> {
    const inserts = categorias
      .filter(c => c.registros_hoje.length === 0)
      .map(c => ({
        id_categoria: c.id,
        data: dataIso,
        valor_gasto: 0,
        descricao: 'Zerado'
      }));

    if (inserts.length === 0) return;

    const { error } = await supabase
      .from('registros_diarios')
      .insert(inserts);

    if (error) throw error;
  },

  // Insere um lote de registros com valor 0 para preencher lacunas passadas
  async zerarLacunasBatch(inserts: {id_categoria: string, data: string, valor_gasto: number, descricao: string}[]): Promise<void> {
    if (inserts.length === 0) return;
    const { error } = await supabase
      .from('registros_diarios')
      .insert(inserts);
    if (error) throw error;
  }
};
