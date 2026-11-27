import { supabase } from '../lib/supabase';
import type { CompraParcelada, Configuracao, LimiteParcelasHistorico, PagamentoFatura, CategoriaCartao } from '../types/database.types';

function getCurrentYearMonth(): string {
  const now = new Date();
  return `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
}

export function resolveLimiteParcelasParaMes(
  historico: LimiteParcelasHistorico[],
  mesAno: string,
  fallbackLimite: number = 0
): number {
  const versao = historico
    .filter(h => h.mes_ano_inicio <= mesAno)
    .sort((a, b) => b.mes_ano_inicio.localeCompare(a.mes_ano_inicio))[0];

  if (versao) return Number(versao.limite_mensal);
  return Number(fallbackLimite) || 0;
}

// Helper para calcular data anterior (YYYY-MM)
export const getMesAnoAnteriorHelper = (mesAnoStr: string): string => {
  const [year, month] = mesAnoStr.split('-').map(Number);
  const date = new Date(year, month - 2, 1);
  const newY = date.getFullYear();
  const newM = String(date.getMonth() + 1).padStart(2, '0');
  return `${newY}-${newM}`;
};

// Helper para verificar se a compra está ativa em determinado mês e calcular status
export function getParcelaCartaoInfo(compra: CompraParcelada, mesAno: string) {
  const [startY, startM] = compra.mes_ano_inicio.split('-').map(Number);
  const [currY, currM] = mesAno.split('-').map(Number);
  const diff = (currY - startY) * 12 + (currM - startM);

  if (diff < 0) {
    return {
      ativa: false,
      numeroParcelaAtual: null as number | null,
      totalParcelas: compra.num_parcelas,
      isRecorrente: !!compra.recorrente,
      canceladaFutura: false
    };
  }

  if (compra.recorrente) {
    if (!compra.mes_ano_fim) {
      return {
        ativa: true,
        numeroParcelaAtual: null as number | null,
        totalParcelas: null as number | null,
        isRecorrente: true,
        canceladaFutura: false
      };
    }

    if (mesAno <= compra.mes_ano_fim) {
      return {
        ativa: true,
        numeroParcelaAtual: null as number | null,
        totalParcelas: null as number | null,
        isRecorrente: true,
        canceladaFutura: false
      };
    }

    return {
      ativa: false,
      numeroParcelaAtual: null as number | null,
      totalParcelas: null as number | null,
      isRecorrente: true,
      canceladaFutura: true
    };
  }

  if (diff < compra.num_parcelas) {
    return {
      ativa: true,
      numeroParcelaAtual: diff + 1,
      totalParcelas: compra.num_parcelas,
      isRecorrente: false,
      canceladaFutura: false
    };
  }

  return {
    ativa: false,
    numeroParcelaAtual: null as number | null,
    totalParcelas: compra.num_parcelas,
    isRecorrente: false,
    canceladaFutura: false
  };
}

export const parcelasService = {
  // Configurações Globais
  async fetchConfiguracao(): Promise<Configuracao | null> {
    const { data, error } = await supabase
      .from('configuracoes')
      .select('*')
      .limit(1)
      .single();
    
    // Se não existir, podemos tratar na UI, mas o DB já deve ter criado
    if (error && error.code !== 'PGRST116') throw error;
    return data || null;
  },

  async fetchHistoricoLimiteParcelas(): Promise<LimiteParcelasHistorico[]> {
    const { data, error } = await supabase
      .from('limite_parcelas_historico')
      .select('*')
      .order('mes_ano_inicio', { ascending: true });

    if (error) throw error;
    return (data || []) as LimiteParcelasHistorico[];
  },

  async fetchLimiteParcelasNoMes(mesAno: string): Promise<number> {
    const [historico, config] = await Promise.all([
      this.fetchHistoricoLimiteParcelas(),
      this.fetchConfiguracao()
    ]);
    return resolveLimiteParcelasParaMes(historico, mesAno, config?.limite_mensal_parcelas || 0);
  },

  async updateLimiteParcelas(limite: number, aPartirDeMesAno?: string): Promise<void> {
    const mesRef = aPartirDeMesAno || getCurrentYearMonth();
    const [config, historico] = await Promise.all([
      this.fetchConfiguracao(),
      this.fetchHistoricoLimiteParcelas()
    ]);

    // Garante que o valor anterior fique preservado para meses anteriores a mesRef
    const hasEntryBefore = historico.some(h => h.mes_ano_inicio < mesRef);
    if (!hasEntryBefore && config && config.limite_mensal_parcelas !== undefined) {
      const { error: errSeed } = await supabase
        .from('limite_parcelas_historico')
        .upsert(
          [{ mes_ano_inicio: '2000-01', limite_mensal: Number(config.limite_mensal_parcelas) }],
          { onConflict: 'mes_ano_inicio' }
        );
      if (errSeed) throw errSeed;
    }

    // Remove eventuais alterações futuras para que a edição passe a valer de mesRef para frente
    const { error: errDelFuture } = await supabase
      .from('limite_parcelas_historico')
      .delete()
      .gt('mes_ano_inicio', mesRef);
    if (errDelFuture) throw errDelFuture;

    // Registra/atualiza a versão vigente a partir de mesRef
    const { error: errUpsert } = await supabase
      .from('limite_parcelas_historico')
      .upsert(
        [{ mes_ano_inicio: mesRef, limite_mensal: limite }],
        { onConflict: 'mes_ano_inicio' }
      );
    if (errUpsert) throw errUpsert;

    // Mantém a tabela configuracoes sincronizada com o limite mais recente
    if (config) {
      const { error } = await supabase
        .from('configuracoes')
        .update({ limite_mensal_parcelas: limite })
        .eq('id', config.id);
      if (error) throw error;
    } else {
      const { error } = await supabase
        .from('configuracoes')
        .insert([{ limite_mensal_parcelas: limite }]);
      if (error) throw error;
    }
  },

  async updateGeminiApiKey(key: string): Promise<void> {
    const config = await this.fetchConfiguracao();
    if (config) {
      const { error } = await supabase
        .from('configuracoes')
        .update({ gemini_api_key: key })
        .eq('id', config.id);
      if (error) throw error;
    } else {
      const { error } = await supabase
        .from('configuracoes')
        .insert([{ gemini_api_key: key }]);
      if (error) throw error;
    }
  },

  // Compras Parceladas e Recorrentes
  async fetchTodasParcelas(): Promise<CompraParcelada[]> {
    // Busca todas as parcelas cadastradas. O frontend fará o filtro para saber quais afetam o mês atual
    const { data, error } = await supabase
      .from('compras_parceladas')
      .select('*')
      .order('created_at', { ascending: false });

    if (error) throw error;
    return data || [];
  },

  async addParcela(
    nome_compra: string, 
    valor_total: number, 
    num_parcelas: number, 
    valor_parcela: number, 
    mes_ano_inicio: string,
    descricao: string | null = null,
    data_compra: string = `${mes_ano_inicio}-01`,
    id_categoria: string | null = null,
    recorrente: boolean = false,
    mes_ano_fim: string | null = null
  ): Promise<CompraParcelada> {
    const { data, error } = await supabase
      .from('compras_parceladas')
      .insert([{ 
        nome_compra, 
        valor_total, 
        num_parcelas, 
        valor_parcela, 
        mes_ano_inicio, 
        descricao, 
        data_compra, 
        id_categoria,
        recorrente,
        mes_ano_fim
      }])
      .select()
      .single();

    if (error) throw error;
    return data;
  },

  async updateParcela(
    id: string, 
    nome_compra: string, 
    valor_total: number, 
    num_parcelas: number, 
    valor_parcela: number, 
    mes_ano_inicio: string,
    descricao: string | null = null,
    data_compra: string = `${mes_ano_inicio}-01`,
    id_categoria: string | null = null,
    recorrente: boolean = false,
    mes_ano_fim: string | null = null
  ): Promise<void> {
    const { error } = await supabase
      .from('compras_parceladas')
      .update({ 
        nome_compra, 
        valor_total, 
        num_parcelas, 
        valor_parcela, 
        mes_ano_inicio, 
        descricao, 
        data_compra, 
        id_categoria,
        recorrente,
        mes_ano_fim
      })
      .eq('id', id);

    if (error) throw error;
  },

  async cancelarAssinatura(id: string, aPartirDeMesAno: string): Promise<void> {
    const mesFim = getMesAnoAnteriorHelper(aPartirDeMesAno);
    const { error } = await supabase
      .from('compras_parceladas')
      .update({ mes_ano_fim: mesFim })
      .eq('id', id);

    if (error) throw error;
  },

  async reativarAssinatura(id: string): Promise<void> {
    const { error } = await supabase
      .from('compras_parceladas')
      .update({ mes_ano_fim: null })
      .eq('id', id);

    if (error) throw error;
  },

  async deleteParcela(id: string, aPartirDeMesAno?: string): Promise<void> {
    if (aPartirDeMesAno) {
      const { data: compra } = await supabase
        .from('compras_parceladas')
        .select('*')
        .eq('id', id)
        .maybeSingle();

      if (compra && compra.recorrente && compra.mes_ano_inicio < aPartirDeMesAno) {
        const mesFim = getMesAnoAnteriorHelper(aPartirDeMesAno);
        const { error: errUpd } = await supabase
          .from('compras_parceladas')
          .update({ mes_ano_fim: mesFim })
          .eq('id', id);
        if (errUpd) throw errUpd;
        return;
      }
    }

    const { error } = await supabase
      .from('compras_parceladas')
      .delete()
      .eq('id', id);

    if (error) throw error;
  },

  // Categorias de Cartão de Crédito
  async fetchCategoriasCartao(): Promise<CategoriaCartao[]> {
    const { data, error } = await supabase
      .from('categorias_cartao')
      .select('*')
      .order('nome', { ascending: true });

    if (error) throw error;
    return data || [];
  },

  async addCategoriaCartao(nome: string): Promise<CategoriaCartao> {
    const { data, error } = await supabase
      .from('categorias_cartao')
      .insert([{ nome }])
      .select()
      .single();

    if (error) throw error;
    return data;
  },

  async deleteCategoriaCartao(id: string): Promise<void> {
    const { error } = await supabase
      .from('categorias_cartao')
      .delete()
      .eq('id', id);

    if (error) throw error;
  },

  // Pagamento de Faturas
  async fetchPagamentoFatura(mesAno: string): Promise<PagamentoFatura | null> {
    const { data, error } = await supabase
      .from('pagamentos_faturas')
      .select('*')
      .eq('mes_ano', mesAno)
      .maybeSingle();

    if (error) throw error;
    return data || null;
  },

  async upsertPagamentoFatura(
    mesAno: string, 
    pago: boolean, 
    diaPagamentoReal: number | null, 
    valorPago: number,
    dataPagamentoReal?: string | null
  ): Promise<void> {
    const existing = await this.fetchPagamentoFatura(mesAno);
    if (existing) {
      const { error } = await supabase
        .from('pagamentos_faturas')
        .update({
          pago,
          dia_pagamento_real: diaPagamentoReal,
          valor_pago: valorPago,
          data_pagamento_real: dataPagamentoReal ?? null
        })
        .eq('id', existing.id);
      if (error) throw error;
    } else {
      const { error } = await supabase
        .from('pagamentos_faturas')
        .insert([{
          mes_ano: mesAno,
          pago,
          dia_pagamento_real: diaPagamentoReal,
          valor_pago: valorPago,
          data_pagamento_real: dataPagamentoReal ?? null
        }]);
      if (error) throw error;
    }
  }
};
