import { supabase } from '../lib/supabase';
import { getLocalYearMonth, isGastoFixoPago } from './gastosFixos';
import { resolveCategoriasParaMes, resolveNomeCategoriaParaMes } from './gastosDiarios';

export type SimulationCategory = 'entrada' | 'fixo' | 'diario' | 'cartao';

export interface SimulatedItem {
  id: string; // unique identifier (original db id or generated for custom)
  origemId?: string; // original db id if derived from official
  tipo: SimulationCategory;
  descricao: string;
  valorOriginal: number; // default value (real executed value if already executed, or base projected)
  valorSimulado: number;
  diaPrevistoOriginal: number;
  diaSimulado: number;
  isOficialEfetuado: boolean; // true = executed in real life (now editable in simulation!)
  isCustom: boolean; // true = added by user in simulation
  ativo: boolean; // user can toggle item on/off in simulation
  detalhes?: string;
}

export interface SimulatedDayPoint {
  dia: number;
  diaFormatado: string;
  diaSemana: string;
  entradas: { descricao: string; valor: number; valorOriginal?: number; diaOriginal?: number; isExecutado: boolean; isSimulado?: boolean; isAjustado?: boolean }[];
  saidasFixas: { descricao: string; valor: number; valorOriginal?: number; diaOriginal?: number; isExecutado: boolean; isSimulado?: boolean; isAjustado?: boolean }[];
  saidasDiarias: { descricao: string; valor: number; valorOriginal?: number; diaOriginal?: number; isExecutado: boolean; isSimulado?: boolean; isAjustado?: boolean }[];
  totalEntradas: number;
  totalSaidasFixas: number;
  totalSaidasDiarias: number;
  saldoConta: number;
  saldoReserva: number;
  isToday: boolean;
}

export interface MonthItemOverride {
  valorSimulado: number;
  diaSimulado: number;
  ativo: boolean;
}

export interface MonthSimulationState {
  mesAno: string;
  saldoFinalSimulado: number;
  saldoFinalOficial: number;
  hasUserEdits: boolean;
  itemOverrides?: { [itemId: string]: MonthItemOverride };
  customItems?: SimulatedItem[];
  limiteDiarioSimulado?: number;
  customDailyExpenses?: { [dia: number]: number };
}

export interface SimulationBaseData {
  mesAno: string;
  daysInMonth: number;
  saldoInicialConta: number; // Saldo de abertura do dia 01 (herdado do fechamento do mês anterior)
  saldoInicialReserva: number;
  items: SimulatedItem[];
  limiteDiarioPadrao: number; // default daily projected limit
  gastosDiariosPorDia: { [dia: number]: { descricao: string; valor: number }[] };
  faturaCartaoInfo: {
    valor: number;
    pago: boolean;
    diaPagamento: number;
    mesRotulo: string;
  };
}

export interface SimulationSummary {
  saldoInicial: number;
  saldoFinalSimulado: number;
  saldoFinalOficial: number;
  diferenca: number;
  totalEntradasSimuladas: number;
  totalSaidasFixasSimuladas: number;
  totalSaidasDiariasSimuladas: number;
  totalEntradasOficiais: number;
  totalSaidasFixasOficiais: number;
  totalSaidasDiariasOficiais: number;
}

// Helpers
const parseMesAno = (mesAno: string) => {
  const [y, m] = mesAno.split('-').map(Number);
  return { year: y, month: m };
};

const addMonths = (mesAno: string, count: number): string => {
  const { year, month } = parseMesAno(mesAno);
  const date = new Date(year, month - 1 + count, 1);
  const newY = date.getFullYear();
  const newM = String(date.getMonth() + 1).padStart(2, '0');
  return `${newY}-${newM}`;
};

const getMesAnoAnterior = (mesAno: string): string => {
  const [year, month] = mesAno.split('-').map(Number);
  const date = new Date(year, month - 2, 1);
  const newY = date.getFullYear();
  const newM = String(date.getMonth() + 1).padStart(2, '0');
  return `${newY}-${newM}`;
};

function getParcelaAtual(mesAnoInicio: string, mesAnoAtual: string, numParcelas: number, recorrente?: boolean, mesAnoFim?: string | null): number | null {
  const [startY, startM] = mesAnoInicio.split('-').map(Number);
  const [currY, currM] = mesAnoAtual.split('-').map(Number);
  const diff = (currY - startY) * 12 + (currM - startM);
  
  if (diff < 0) return null;

  if (recorrente) {
    if (!mesAnoFim || mesAnoAtual <= mesAnoFim) {
      return 1;
    }
    return null;
  }

  if (diff >= 0 && diff < numParcelas) {
    return diff + 1;
  }
  return null;
}

const getSalarioForMonth = (dbSalarios: any[], mesAno: string) => {
  const exact = dbSalarios.find(s => s.mes_ano === mesAno);
  if (exact) return exact;

  const inherited = [...dbSalarios]
    .filter(s => s.mes_ano <= mesAno)
    .sort((a, b) => b.mes_ano.localeCompare(a.mes_ano))[0];

  if (inherited) {
    return {
      ...inherited,
      mes_ano: mesAno,
      valor_real: null,
      data_real: null,
      id: ''
    };
  }
  return null;
};

const SESSION_STORAGE_SIM_KEY = 'dinx_simulations_store_v2';

function loadStoredSimulations(): Record<string, MonthSimulationState> {
  try {
    const raw = sessionStorage.getItem(SESSION_STORAGE_SIM_KEY);
    if (raw) {
      return JSON.parse(raw);
    }
  } catch (e) {
    console.error('Erro ao ler simulações do sessionStorage:', e);
  }
  return {};
}

function persistStoredSimulations(store: Record<string, MonthSimulationState>) {
  try {
    sessionStorage.setItem(SESSION_STORAGE_SIM_KEY, JSON.stringify(store));
  } catch (e) {
    console.error('Erro ao salvar simulações no sessionStorage:', e);
  }
}

const simulationsStore: Record<string, MonthSimulationState> = loadStoredSimulations();

export const simulacoesService = {
  saveMonthSimulation(mesAno: string, state: MonthSimulationState): void {
    simulationsStore[mesAno] = { ...state };
    persistStoredSimulations(simulationsStore);
  },

  getMonthSimulation(mesAno: string): MonthSimulationState | null {
    return simulationsStore[mesAno] || null;
  },

  clearMonthSimulation(mesAno: string): void {
    delete simulationsStore[mesAno];
    persistStoredSimulations(simulationsStore);
  },

  clearAllSimulations(): void {
    Object.keys(simulationsStore).forEach(k => delete simulationsStore[k]);
    persistStoredSimulations(simulationsStore);
  },

  getAllSimulatedMonths(): string[] {
    return Object.keys(simulationsStore).filter(k => simulationsStore[k].hasUserEdits);
  },

  hasActiveSimulations(): boolean {
    return Object.values(simulationsStore).some(s => s.hasUserEdits);
  },

  /**
   * Calcula o saldo inicial da simulação de um mês com base nos meses anteriores simulados.
   * O que é levado de um mês para o outro é APENAS o total resultante da simulação na linha do tempo.
   * Se o mês anterior direto (M-1) teve simulação com saldo final calculado, usa ele diretamente.
   * Se o usuário pulou meses, propaga o delta acumulado da simulação mais recente.
   */
  getSimulatedOpeningBalance(targetMesAno: string, officialOpeningBalance: number): number {
    const prevMesAno = getMesAnoAnterior(targetMesAno);
    const prevSim = simulationsStore[prevMesAno];

    if (prevSim && prevSim.saldoFinalSimulado !== undefined) {
      return Number(prevSim.saldoFinalSimulado.toFixed(2));
    }

    // Procura o mês simulado mais recente anterior a targetMesAno
    const simulatedMonths = Object.keys(simulationsStore)
      .filter(m => m < targetMesAno && simulationsStore[m].saldoFinalSimulado !== undefined)
      .sort();

    if (simulatedMonths.length > 0) {
      const mostRecent = simulatedMonths[simulatedMonths.length - 1];
      const recentSim = simulationsStore[mostRecent];
      const delta = (recentSim.saldoFinalSimulado ?? 0) - (recentSim.saldoFinalOficial ?? 0);
      return Number((officialOpeningBalance + delta).toFixed(2));
    }

    return officialOpeningBalance;
  },
  /**
   * Fetches official data directly from Supabase tables and builds the initial baseline.
   */
  async loadBaseData(currentMonthDate: Date): Promise<SimulationBaseData> {
    const targetYear = currentMonthDate.getFullYear();
    const targetMonth = currentMonthDate.getMonth();
    const currentMonthIso = `${targetYear}-${String(targetMonth + 1).padStart(2, '0')}`;
    const daysInMonth = new Date(targetYear, targetMonth + 1, 0).getDate();

    // 1. Fetch all real records from database
    const [
      { data: dbEntradas },
      { data: dbRegEntradas },
      { data: dbGastosFixos },
      { data: dbRegGastosFixos },
      { data: dbCategoriasDiarias },
      { data: dbCategoriasDiariasHist },
      { data: dbRegistrosDiarios },
      { data: dbComprasParceladas },
      { data: dbPagamentosFaturas },
      { data: dbMovsReserva },
      { data: dbRegsReserva },
      { data: dbSalarios }
    ] = await Promise.all([
      supabase.from('entradas').select('*'),
      supabase.from('registros_entradas').select('*'),
      supabase.from('gastos_fixos').select('*'),
      supabase.from('registros_gastos_fixos').select('*'),
      supabase.from('categorias_diarias').select('*'),
      supabase.from('categorias_diarias_historico').select('*'),
      supabase.from('registros_diarios').select('*'),
      supabase.from('compras_parceladas').select('*'),
      supabase.from('pagamentos_faturas').select('*'),
      supabase.from('movimentacoes_reserva').select('*'),
      supabase.from('registros_movimentacoes_reserva').select('*'),
      supabase.from('salario').select('*')
    ]);

    // 2. Build past months range
    let startYear = targetYear - 1;
    let startMonth = 0;
    const allDates: string[] = [];
    if (dbEntradas) dbEntradas.forEach(e => allDates.push(e.data_entrada.substring(0, 7)));
    if (dbRegEntradas) dbRegEntradas.forEach(r => allDates.push(r.mes_ano));
    if (dbRegGastosFixos) dbRegGastosFixos.forEach(r => allDates.push(r.mes_ano));
    if (dbRegistrosDiarios) dbRegistrosDiarios.forEach(r => allDates.push(r.data.substring(0, 7)));
    if (dbComprasParceladas) dbComprasParceladas.forEach(p => allDates.push(p.mes_ano_inicio));
    if (dbPagamentosFaturas) dbPagamentosFaturas.forEach(f => allDates.push(f.mes_ano));

    if (allDates.length > 0) {
      allDates.sort();
      const [minY, minM] = allDates[0].split('-').map(Number);
      if (minY < targetYear || (minY === targetYear && (minM - 1) < targetMonth)) {
        startYear = minY;
        startMonth = minM - 1;
      }
    }

    const pastMonths: string[] = [];
    let tempDate = new Date(startYear, startMonth, 1);
    const limitDate = new Date(targetYear, targetMonth, 1);
    while (tempDate < limitDate) {
      const y = tempDate.getFullYear();
      const mStr = String(tempDate.getMonth() + 1).padStart(2, '0');
      pastMonths.push(`${y}-${mStr}`);
      tempDate.setMonth(tempDate.getMonth() + 1);
    }

    // Build virtual salarios
    const minMonth = pastMonths.length > 0 ? pastMonths[0] : currentMonthIso;
    const maxReferenceMonth = addMonths(currentMonthIso, 2);
    const virtualSalarios: any[] = [];
    let tempM = minMonth;
    while (tempM <= maxReferenceMonth) {
      const sal = getSalarioForMonth(dbSalarios || [], tempM);
      if (sal) virtualSalarios.push(sal);
      tempM = addMonths(tempM, 1);
    }

    // 3. Compute retroactive balance up to M-1 (opening balance on Day 1 of Month M)
    let saldoAcumulado = 0;
    let reserveBalance = 0;

    for (const m of pastMonths) {
      let inflowsM = 0;
      const pontuaisEmM = (dbEntradas || []).filter(e => !e.projetar && e.data_entrada.substring(0, 7) === m);
      pontuaisEmM.forEach(e => { inflowsM += Number(e.valor_previsto_base); });

      const recorrentesEmM = (dbEntradas || []).filter(e => {
        if (!e.projetar) return false;
        const sm = e.data_entrada.substring(0, 7);
        return sm <= m && (!e.mes_ano_fim || e.mes_ano_fim >= m);
      });
      recorrentesEmM.forEach(e => {
        const reg = (dbRegEntradas || []).find(r => r.id_entrada === e.id && r.mes_ano === m);
        if (reg && Number(reg.valor_real) > 0) inflowsM += Number(reg.valor_real);
        else if (e.ativo) inflowsM += Number(e.valor_previsto_base);
      });

      let salarioMTotal = 0;
      virtualSalarios.forEach(s => {
        let physicalMonth = '';
        if (s.data_real) physicalMonth = s.data_real.substring(0, 7);
        else { const desvio = s.desvio_mes_deposito ?? 0; physicalMonth = addMonths(s.mes_ano, desvio); }
        if (physicalMonth === m) {
          if (s.valor_real !== null && s.valor_real !== undefined) salarioMTotal += Number(s.valor_real);
          else if (s.valor_previsto > 0) salarioMTotal += Number(s.valor_previsto);
        }
      });
      inflowsM += salarioMTotal;

      let fixedM = 0;
      const fixosVigentes = (dbGastosFixos || []).filter(f => {
        const isCreated = !f.created_at || getLocalYearMonth(f.created_at) <= m;
        const isNotEnded = !f.mes_ano_fim || f.mes_ano_fim >= m;
        return isCreated && isNotEnded && (f.ativo || (dbRegGastosFixos || []).some(r => r.id_gasto_fixo === f.id && r.mes_ano === m));
      });
      fixosVigentes.forEach(f => {
        const reg = (dbRegGastosFixos || []).find(r => r.id_gasto_fixo === f.id && r.mes_ano === m);
        const isPaid = isGastoFixoPago(reg);
        if (isPaid) fixedM += Number(reg!.valor_real ?? 0);
        else if (f.ativo) fixedM += (reg && reg.valor_previsto_ajustado !== null ? Number(reg.valor_previsto_ajustado) : Number(f.valor_previsto_base));
      });

      const dailyM = (dbRegistrosDiarios || [])
        .filter(r => r.data.substring(0, 7) === m)
        .reduce((sum, r) => sum + Number(r.valor_gasto), 0);

      // Fatura Cartão paga em M
      let ccM = 0;
      (dbPagamentosFaturas || []).filter(f => f.pago).forEach(f => {
        const dataPago = f.data_pagamento_real;
        const physicalMonth = dataPago ? dataPago.substring(0, 7) : addMonths(f.mes_ano, 1);
        if (physicalMonth === m) {
          const faturaVal = (f.valor_pago && Number(f.valor_pago) > 0)
            ? Number(f.valor_pago)
            : (dbComprasParceladas || []).filter(compra => {
                const p = getParcelaAtual(compra.mes_ano_inicio, f.mes_ano, compra.num_parcelas, compra.recorrente, compra.mes_ano_fim);
                return p !== null;
              }).reduce((sum, p) => sum + Number(p.valor_parcela), 0);
          ccM += faturaVal;
        }
      });

      let reservaInflowsM = 0;
      let reservaOutflowsM = 0;
      (dbMovsReserva || []).filter(mov => !mov.projetar && mov.data_movimentacao.substring(0, 7) === m && mov.afeta_conta_geral).forEach(mov => {
        if (mov.tipo === 'saida') reservaInflowsM += Number(mov.valor_previsto_base);
        else reservaOutflowsM += Number(mov.valor_previsto_base);
      });
      (dbMovsReserva || []).filter(mov => mov.projetar && mov.data_movimentacao.substring(0, 7) <= m && (!mov.mes_ano_fim || mov.mes_ano_fim >= m)).forEach(mov => {
        const reg = (dbRegsReserva || []).find(r => r.id_movimentacao === mov.id && r.mes_ano === m);
        if (reg) {
          if (reg.afeta_conta_geral) {
            if (mov.tipo === 'saida') reservaInflowsM += Number(reg.valor_real);
            else reservaOutflowsM += Number(reg.valor_real);
          }
        } else if (mov.ativo && mov.afeta_conta_geral) {
          if (mov.tipo === 'saida') reservaInflowsM += Number(mov.valor_previsto_base);
          else reservaOutflowsM += Number(mov.valor_previsto_base);
        }
      });

      saldoAcumulado += (inflowsM + reservaInflowsM - fixedM - dailyM - ccM - reservaOutflowsM);

      // Reserve balance for past months
      (dbMovsReserva || []).filter(mov => !mov.projetar && mov.data_movimentacao.substring(0, 7) === m).forEach(mov => {
        if (mov.tipo === 'entrada') reserveBalance += Number(mov.valor_previsto_base);
        else reserveBalance -= Number(mov.valor_previsto_base);
      });
      (dbRegsReserva || []).filter(r => r.mes_ano === m).forEach(r => {
        const parent = (dbMovsReserva || []).find(mov => mov.id === r.id_movimentacao);
        if (parent && (!parent.mes_ano_fim || r.mes_ano <= parent.mes_ano_fim)) {
          if (parent.tipo === 'entrada') reserveBalance += Number(r.valor_real);
          else reserveBalance -= Number(r.valor_real);
        }
      });
    }

    // 4. Build simulation items from current month
    const items: SimulatedItem[] = [];
    const mesesAbrev = ['Jan', 'Fev', 'Mar', 'Abr', 'Mai', 'Jun', 'Jul', 'Ago', 'Set', 'Out', 'Nov', 'Dez'];

    // a) Salários
    virtualSalarios.forEach(s => {
      let isExec = false;
      let valor = 0;
      const desvio = s.desvio_mes_deposito ?? 0;
      const physicalMonth = s.data_real ? s.data_real.substring(0, 7) : addMonths(s.mes_ano, desvio);
      const diaPrevistoOficial = s.dia_previsto || 5;

      if (s.data_real) {
        valor = Number(s.valor_real);
        isExec = true;
      } else {
        valor = Number(s.valor_previsto);
        isExec = false;
      }

      if (physicalMonth === currentMonthIso && valor > 0) {
        const [refY, refM] = s.mes_ano.split('-').map(Number);
        const desc = `Salário ${mesesAbrev[refM - 1]}/${String(refY).slice(-2)}`;
        items.push({
          id: `salario_${s.mes_ano}`,
          origemId: s.id,
          tipo: 'entrada',
          descricao: desc,
          valorOriginal: valor,
          valorSimulado: valor,
          diaPrevistoOriginal: diaPrevistoOficial,
          diaSimulado: diaPrevistoOficial,
          isOficialEfetuado: isExec,
          isCustom: false,
          ativo: true,
          detalhes: isExec ? `Salário recebido${s.data_real ? ` (dia ${Number(s.data_real.split('-')[2])})` : ''}` : 'Salário previsto'
        });
      }
    });

    // b) Entradas pontuais
    const pontuaisNoMes = (dbEntradas || []).filter(e => !e.projetar && e.data_entrada.substring(0, 7) === currentMonthIso);
    pontuaisNoMes.forEach(e => {
      const entryDay = Number(e.data_entrada.split('-')[2]);
      const valor = Number(e.valor_previsto_base);
      items.push({
        id: `entrada_pontual_${e.id}`,
        origemId: e.id,
        tipo: 'entrada',
        descricao: e.descricao,
        valorOriginal: valor,
        valorSimulado: valor,
        diaPrevistoOriginal: entryDay,
        diaSimulado: entryDay,
        isOficialEfetuado: true, // Pontuais lançadas são oficiais
        isCustom: false,
        ativo: true,
        detalhes: 'Entrada pontual lançada'
      });
    });

    // c) Entradas recorrentes
    const recorrentesNoMes = (dbEntradas || []).filter(e => {
      if (!e.projetar) return false;
      const sm = e.data_entrada.substring(0, 7);
      return sm <= currentMonthIso && (!e.mes_ano_fim || e.mes_ano_fim >= currentMonthIso);
    });
    recorrentesNoMes.forEach(e => {
      const reg = (dbRegEntradas || []).find(r => r.id_entrada === e.id && r.mes_ano === currentMonthIso);
      const isExec = reg !== undefined && reg !== null && Number(reg.valor_real) > 0;
      const valor = isExec ? Number(reg!.valor_real) : Number(e.valor_previsto_base);
      const entryDay = isExec
        ? (reg!.data_recebimento_real ? Number(reg!.data_recebimento_real.split('-')[2]) : (reg!.dia_recebimento_real || Number(e.data_entrada.split('-')[2])))
        : Number(e.data_entrada.split('-')[2]);

      if (valor > 0 || e.ativo) {
        items.push({
          id: `entrada_recorrente_${e.id}`,
          origemId: e.id,
          tipo: 'entrada',
          descricao: e.descricao,
          valorOriginal: valor,
          valorSimulado: valor,
          diaPrevistoOriginal: entryDay,
          diaSimulado: entryDay,
          isOficialEfetuado: isExec,
          isCustom: false,
          ativo: e.ativo ?? true,
          detalhes: isExec ? (reg!.dia_recebimento_real ? `Confirmada e recebida (dia ${entryDay})` : 'Confirmada e recebida') : 'Recorrente prevista'
        });
      }
    });

    // d) Gastos Fixos
    const activeFixos = (dbGastosFixos || []).filter(f => {
      const isCreated = !f.created_at || getLocalYearMonth(f.created_at) <= currentMonthIso;
      const isNotEnded = !f.mes_ano_fim || f.mes_ano_fim >= currentMonthIso;
      return isCreated && isNotEnded && (f.ativo || (dbRegGastosFixos || []).some(r => r.id_gasto_fixo === f.id && r.mes_ano === currentMonthIso));
    });

    activeFixos.forEach(f => {
      const reg = (dbRegGastosFixos || []).find(r => r.id_gasto_fixo === f.id && r.mes_ano === currentMonthIso);
      const isPaid = isGastoFixoPago(reg);
      const valor = isPaid
        ? Number(reg!.valor_real ?? 0)
        : (reg && reg.valor_previsto_ajustado !== null ? Number(reg.valor_previsto_ajustado) : Number(f.valor_previsto_base));
      const diaPrevistoOficial = f.dia_pagamento_previsto || 10;

      items.push({
        id: `fixo_${f.id}`,
        origemId: f.id,
        tipo: 'fixo',
        descricao: f.nome,
        valorOriginal: valor,
        valorSimulado: valor,
        diaPrevistoOriginal: diaPrevistoOficial,
        diaSimulado: diaPrevistoOficial,
        isOficialEfetuado: isPaid,
        isCustom: false,
        ativo: f.ativo ?? true,
        detalhes: isPaid ? (valor === 0 ? 'Gasto fixo zerado' : (reg!.dia_pagamento_real ? `Gasto fixo pago (dia ${reg!.dia_pagamento_real})` : 'Gasto fixo pago')) : 'Gasto fixo previsto'
      });
    });

    // e) Fatura do Cartão (pagas neste mês ou prevista para este mês)
    const mesAnoAnterior = getMesAnoAnterior(currentMonthIso);
    const [prevY, prevMo] = mesAnoAnterior.split('-').map(Number);
    const prevMonthLabel = `${mesesAbrev[prevMo - 1]}/${String(prevY).slice(-2)}`;
    const faturaAnterior = (dbComprasParceladas || []).filter(compra => getParcelaAtual(compra.mes_ano_inicio, mesAnoAnterior, compra.num_parcelas, compra.recorrente, compra.mes_ano_fim) !== null).reduce((sum, p) => sum + Number(p.valor_parcela), 0);
    const pagoFaturaAnterior = (dbPagamentosFaturas || []).find(f => f.mes_ano === mesAnoAnterior);
    const ccPaid = pagoFaturaAnterior ? pagoFaturaAnterior.pago : false;
    const ccValue = (pagoFaturaAnterior && Number(pagoFaturaAnterior.valor_pago) > 0) ? Number(pagoFaturaAnterior.valor_pago) : faturaAnterior;
    const ccDia = ccPaid && pagoFaturaAnterior ? (pagoFaturaAnterior.data_pagamento_real ? Number(pagoFaturaAnterior.data_pagamento_real.split('-')[2]) : (pagoFaturaAnterior.dia_pagamento_real || 10)) : 10;
    (dbPagamentosFaturas || []).filter(f => f.pago).forEach(pagoFatura => {
      const dataPago = pagoFatura.data_pagamento_real;
      const physicalMonth = dataPago ? dataPago.substring(0, 7) : addMonths(pagoFatura.mes_ano, 1);
      if (physicalMonth === currentMonthIso) {
        const ccValue = (pagoFatura.valor_pago && Number(pagoFatura.valor_pago) > 0)
          ? Number(pagoFatura.valor_pago)
          : (dbComprasParceladas || []).filter(compra => getParcelaAtual(compra.mes_ano_inicio, pagoFatura.mes_ano, compra.num_parcelas, compra.recorrente, compra.mes_ano_fim) !== null).reduce((sum, p) => sum + Number(p.valor_parcela), 0);
        const [fy, fm] = pagoFatura.mes_ano.split('-').map(Number);
        const fLabel = `${mesesAbrev[fm - 1]}/${String(fy).slice(-2)}`;

        items.push({
          id: `fatura_cartao_${pagoFatura.mes_ano}`,
          origemId: pagoFatura.id,
          tipo: 'cartao',
          descricao: `Fatura Cartão (${fLabel})`,
          valorOriginal: ccValue,
          valorSimulado: ccValue,
          diaPrevistoOriginal: 10,
          diaSimulado: 10,
          isOficialEfetuado: true,
          isCustom: false,
          ativo: true,
          detalhes: dataPago ? `Fatura paga em ${dataPago.split('-').reverse().join('/')}` : 'Fatura paga'
        });
      }
    });

    // Se a fatura do mês anterior não foi paga até/neste mês, adicionar como a vencer dia 10
    const isM1SimPaidInOrBefore = (dbPagamentosFaturas || []).some(f => {
      if (f.mes_ano !== mesAnoAnterior || !f.pago) return false;
      const dataPago = f.data_pagamento_real;
      const physicalMonth = dataPago ? dataPago.substring(0, 7) : addMonths(f.mes_ano, 1);
      return physicalMonth <= currentMonthIso;
    });

    if (!isM1SimPaidInOrBefore && faturaAnterior > 0) {
      items.push({
        id: `fatura_cartao_${mesAnoAnterior}`,
        origemId: undefined,
        tipo: 'cartao',
        descricao: `Fatura Cartão (${prevMonthLabel})`,
        valorOriginal: faturaAnterior,
        valorSimulado: faturaAnterior,
        diaPrevistoOriginal: 10,
        diaSimulado: 10,
        isOficialEfetuado: false,
        isCustom: false,
        ativo: true,
        detalhes: 'Fatura a vencer dia 10'
      });
    }

    // f) Movimentações da Reserva no mês atual
    const activeMovsReserva = (dbMovsReserva || []).filter(mov => {
      const sm = mov.data_movimentacao.substring(0, 7);
      if (!mov.projetar) return sm === currentMonthIso && mov.afeta_conta_geral;
      if (sm > currentMonthIso) return false;
      if (mov.mes_ano_fim && currentMonthIso > mov.mes_ano_fim) return false;
      return mov.afeta_conta_geral;
    });

    activeMovsReserva.forEach(mov => {
      if (mov.tipo === 'saida') {
        // Resgate da reserva para a conta (Entrada na conta)
        if (!mov.projetar) {
          const entryDay = Number(mov.data_movimentacao.split('-')[2]);
          items.push({
            id: `reserva_resgate_${mov.id}`,
            origemId: mov.id,
            tipo: 'entrada',
            descricao: `Resgate Reserva: ${mov.descricao}`,
            valorOriginal: Number(mov.valor_previsto_base),
            valorSimulado: Number(mov.valor_previsto_base),
            diaPrevistoOriginal: entryDay,
            diaSimulado: entryDay,
            isOficialEfetuado: true,
            isCustom: false,
            ativo: true,
            detalhes: 'Resgate de reserva efetuado'
          });
        } else {
          const reg = (dbRegsReserva || []).find(r => r.id_movimentacao === mov.id && r.mes_ano === currentMonthIso);
          const isExec = !!reg;
          const valor = isExec ? Number(reg!.valor_real) : Number(mov.valor_previsto_base);
          const diaPrevistoOficial = mov.dia_movimentacao_previsto || 15;

          if (valor > 0 || mov.ativo) {
            items.push({
              id: `reserva_resgate_${mov.id}`,
              origemId: mov.id,
              tipo: 'entrada',
              descricao: `Resgate Reserva: ${mov.descricao}`,
              valorOriginal: valor,
              valorSimulado: valor,
              diaPrevistoOriginal: diaPrevistoOficial,
              diaSimulado: diaPrevistoOficial,
              isOficialEfetuado: isExec,
              isCustom: false,
              ativo: mov.ativo ?? true,
              detalhes: isExec ? (reg!.dia_movimentacao_real ? `Resgate efetuado (dia ${reg!.dia_movimentacao_real})` : 'Resgate efetuado') : 'Resgate previsto'
            });
          }
        }
      } else {
        // Depósito na reserva vindo da conta (Saída da conta)
        if (!mov.projetar) {
          const entryDay = Number(mov.data_movimentacao.split('-')[2]);
          items.push({
            id: `reserva_deposito_${mov.id}`,
            origemId: mov.id,
            tipo: 'diario',
            descricao: `Depósito Reserva: ${mov.descricao}`,
            valorOriginal: Number(mov.valor_previsto_base),
            valorSimulado: Number(mov.valor_previsto_base),
            diaPrevistoOriginal: entryDay,
            diaSimulado: entryDay,
            isOficialEfetuado: true,
            isCustom: false,
            ativo: true,
            detalhes: 'Depósito em reserva efetuado'
          });
        } else {
          const reg = (dbRegsReserva || []).find(r => r.id_movimentacao === mov.id && r.mes_ano === currentMonthIso);
          const isExec = !!reg;
          const valor = isExec ? Number(reg!.valor_real) : Number(mov.valor_previsto_base);
          const diaPrevistoOficial = mov.dia_movimentacao_previsto || 15;

          if (valor > 0 || mov.ativo) {
            items.push({
              id: `reserva_deposito_${mov.id}`,
              origemId: mov.id,
              tipo: 'fixo',
              descricao: `Depósito Reserva: ${mov.descricao}`,
              valorOriginal: valor,
              valorSimulado: valor,
              diaPrevistoOriginal: diaPrevistoOficial,
              diaSimulado: diaPrevistoOficial,
              isOficialEfetuado: isExec,
              isCustom: false,
              ativo: mov.ativo ?? true,
              detalhes: isExec ? (reg!.dia_movimentacao_real ? `Depósito efetuado (dia ${reg!.dia_movimentacao_real})` : 'Depósito efetuado') : 'Depósito previsto'
            });
          }
        }
      }
    });

    // g) Gastos Diários Reais
    const catNameMap = new Map<string, string>();
    (dbCategoriasDiarias || []).forEach(c => {
      catNameMap.set(c.id, resolveNomeCategoriaParaMes(c, dbCategoriasDiariasHist || [], currentMonthIso));
    });

    const gastosDiariosPorDia: { [dia: number]: { descricao: string; valor: number }[] } = {};
    for (let d = 1; d <= daysInMonth; d++) {
      const dayStr = `${currentMonthIso}-${String(d).padStart(2, '0')}`;
      const records = (dbRegistrosDiarios || []).filter(r => r.data === dayStr);
      if (records.length > 0) {
        gastosDiariosPorDia[d] = records
          .filter(r => Number(r.valor_gasto) > 0)
          .map(r => {
            const catName = r.id_categoria ? (catNameMap.get(r.id_categoria) || 'Categoria') : 'Gasto Pontual';
            const desc = r.descricao && r.descricao !== 'Zerado' ? `${r.descricao} (${catName})` : catName;
            return { descricao: desc, valor: Number(r.valor_gasto) };
          });
      }
    }

    const catsVigentes = resolveCategoriasParaMes(dbCategoriasDiarias || [], dbCategoriasDiariasHist || [], currentMonthIso);
    const totalLimiteMensalCategorias = catsVigentes.reduce((sum, c) => sum + Number(c.limite_mensal), 0);
    const limiteDiarioPadrao = daysInMonth > 0 ? Number((totalLimiteMensalCategorias / daysInMonth).toFixed(2)) : 0;

    return {
      mesAno: currentMonthIso,
      daysInMonth,
      saldoInicialConta: Number(saldoAcumulado.toFixed(2)),
      saldoInicialReserva: Number(reserveBalance.toFixed(2)),
      items,
      limiteDiarioPadrao,
      gastosDiariosPorDia,
      faturaCartaoInfo: {
        valor: ccValue,
        pago: ccPaid,
        diaPagamento: ccDia,
        mesRotulo: prevMonthLabel
      }
    };
  },

  /**
   * Recalculates the day-by-day financial progression and summary metrics based on simulation inputs.
   */
  calculateSimulationTimeline(
    baseData: SimulationBaseData,
    simulatedItems: SimulatedItem[],
    limiteDiarioSimulado: number,
    customDailyExpenses: { [dia: number]: number } = {}
  ): { points: SimulatedDayPoint[]; summary: SimulationSummary } {
    const { daysInMonth, mesAno, saldoInicialConta, saldoInicialReserva, gastosDiariosPorDia } = baseData;

    const realToday = new Date();
    const realTodayDay = realToday.getDate();
    const realTodayMonthIso = `${realToday.getFullYear()}-${String(realToday.getMonth() + 1).padStart(2, '0')}`;

    const [yearNum, monthNum] = mesAno.split('-').map(Number);
    const weekdaysAbrev = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

    let runningBalance = saldoInicialConta;
    let runningReserve = saldoInicialReserva;

    const points: SimulatedDayPoint[] = [];

    // Official Baseline Totals (for comparison)
    let totalEntradasOficiais = 0;
    let totalSaidasFixasOficiais = 0;
    let totalSaidasDiariasOficiais = 0;

    // Simulation Totals
    let totalEntradasSimuladas = 0;
    let totalSaidasFixasSimuladas = 0;
    let totalSaidasDiariasSimuladas = 0;

    for (let d = 1; d <= daysInMonth; d++) {
      const isFutureDay = mesAno > realTodayMonthIso || (mesAno === realTodayMonthIso && d > realTodayDay);
      const isToday = mesAno === realTodayMonthIso && d === realTodayDay;
      const dayDate = new Date(yearNum, monthNum - 1, d);
      const diaSemana = weekdaysAbrev[dayDate.getDay()];

      const entradas: { descricao: string; valor: number; valorOriginal?: number; diaOriginal?: number; isExecutado: boolean; isSimulado?: boolean; isAjustado?: boolean }[] = [];
      const saidasFixas: { descricao: string; valor: number; valorOriginal?: number; diaOriginal?: number; isExecutado: boolean; isSimulado?: boolean; isAjustado?: boolean }[] = [];
      const saidasDiarias: { descricao: string; valor: number; valorOriginal?: number; diaOriginal?: number; isExecutado: boolean; isSimulado?: boolean; isAjustado?: boolean }[] = [];

      // 1. Process Simulated Items (Entradas, Fixos, Cartão, Reservas)
      simulatedItems.forEach(item => {
        if (!item.ativo) return;

        const diaAplicado = item.diaSimulado;
        if (diaAplicado !== d) return;

        const valor = item.valorSimulado;
        const isExec = item.isOficialEfetuado;
        const isModified = (item.valorSimulado !== item.valorOriginal) || (item.diaSimulado !== item.diaPrevistoOriginal);
        const isSim = !isExec || item.isCustom || isModified;

        const pointItem = {
          descricao: item.descricao,
          valor,
          valorOriginal: item.valorOriginal,
          diaOriginal: item.diaPrevistoOriginal,
          isExecutado: isExec,
          isSimulado: isSim,
          isAjustado: isExec && isModified
        };

        if (item.tipo === 'entrada') {
          entradas.push(pointItem);
        } else if (item.tipo === 'fixo' || item.tipo === 'cartao') {
          saidasFixas.push(pointItem);
        } else if (item.tipo === 'diario') {
          saidasDiarias.push(pointItem);
        }
      });

      // 2. Process Daily Expenses for Day d
      const realRecordsForDay = gastosDiariosPorDia[d];
      const hasCustomOverride = customDailyExpenses[d] !== undefined;

      if (hasCustomOverride) {
        const customVal = customDailyExpenses[d];
        if (customVal > 0) {
          saidasDiarias.push({
            descricao: realRecordsForDay && realRecordsForDay.length > 0 ? `Gastos diários (Simulado)` : `Gasto diário simulado`,
            valor: customVal,
            valorOriginal: realRecordsForDay ? realRecordsForDay.reduce((sum, r) => sum + r.valor, 0) : undefined,
            isExecutado: Boolean(realRecordsForDay && realRecordsForDay.length > 0),
            isSimulado: true,
            isAjustado: Boolean(realRecordsForDay && realRecordsForDay.length > 0)
          });
        }
      } else if (realRecordsForDay && realRecordsForDay.length > 0) {
        // Official executed daily expenses for this day
        realRecordsForDay.forEach(r => {
          saidasDiarias.push({
            descricao: r.descricao,
            valor: r.valor,
            valorOriginal: r.valor,
            isExecutado: true,
            isSimulado: false,
            isAjustado: false
          });
        });
      } else if (isFutureDay && limiteDiarioSimulado > 0) {
        // Future projected day uses the simulated daily limit
        saidasDiarias.push({
          descricao: `Limite diário projetado`,
          valor: limiteDiarioSimulado,
          isExecutado: false,
          isSimulado: true,
          isAjustado: false
        });
      }

      // 3. Day sums
      const dayTotalEntradas = entradas.reduce((sum, item) => sum + item.valor, 0);
      const dayTotalFixas = saidasFixas.reduce((sum, item) => sum + item.valor, 0);
      const dayTotalDiarias = saidasDiarias.reduce((sum, item) => sum + item.valor, 0);

      runningBalance = runningBalance + dayTotalEntradas - dayTotalFixas - dayTotalDiarias;

      totalEntradasSimuladas += dayTotalEntradas;
      totalSaidasFixasSimuladas += dayTotalFixas;
      totalSaidasDiariasSimuladas += dayTotalDiarias;

      points.push({
        dia: d,
        diaFormatado: String(d).padStart(2, '0'),
        diaSemana,
        entradas,
        saidasFixas,
        saidasDiarias,
        totalEntradas: Number(dayTotalEntradas.toFixed(2)),
        totalSaidasFixas: Number(dayTotalFixas.toFixed(2)),
        totalSaidasDiarias: Number(dayTotalDiarias.toFixed(2)),
        saldoConta: Number(runningBalance.toFixed(2)),
        saldoReserva: Number(runningReserve.toFixed(2)),
        isToday
      });
    }

    // Compute Official summary for baseline comparison
    baseData.items.forEach(item => {
      if (item.isCustom) return;
      if (item.tipo === 'entrada') totalEntradasOficiais += item.valorOriginal;
      else if (item.tipo === 'fixo' || item.tipo === 'cartao') totalSaidasFixasOficiais += item.valorOriginal;
    });
    // Add real daily records + baseline projected daily
    for (let d = 1; d <= daysInMonth; d++) {
      const isFutureDay = mesAno > realTodayMonthIso || (mesAno === realTodayMonthIso && d > realTodayDay);
      const recs = gastosDiariosPorDia[d];
      if (recs && recs.length > 0) {
        totalSaidasDiariasOficiais += recs.reduce((sum, r) => sum + r.valor, 0);
      } else if (isFutureDay) {
        totalSaidasDiariasOficiais += baseData.limiteDiarioPadrao;
      }
    }

    const saldoFinalOficial = Number((saldoInicialConta + totalEntradasOficiais - totalSaidasFixasOficiais - totalSaidasDiariasOficiais).toFixed(2));
    const saldoFinalSimulado = points.length > 0 ? points[points.length - 1].saldoConta : saldoInicialConta;
    const diferenca = Number((saldoFinalSimulado - saldoFinalOficial).toFixed(2));

    const summary: SimulationSummary = {
      saldoInicial: saldoInicialConta,
      saldoFinalSimulado,
      saldoFinalOficial,
      diferenca,
      totalEntradasSimuladas: Number(totalEntradasSimuladas.toFixed(2)),
      totalSaidasFixasSimuladas: Number(totalSaidasFixasSimuladas.toFixed(2)),
      totalSaidasDiariasSimuladas: Number(totalSaidasDiariasSimuladas.toFixed(2)),
      totalEntradasOficiais: Number(totalEntradasOficiais.toFixed(2)),
      totalSaidasFixasOficiais: Number(totalSaidasFixasOficiais.toFixed(2)),
      totalSaidasDiariasOficiais: Number(totalSaidasDiariasOficiais.toFixed(2))
    };

    return { points, summary };
  }
};
