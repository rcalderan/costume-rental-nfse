import {
  BadRequestException,
  HttpException,
  Injectable,
  InternalServerErrorException,
  Logger,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { existsSync, readFileSync } from 'node:fs';
import type {
  CancelarResult,
  EmitirParams,
  EmitirResult,
  IbsCbsInputNt009,
  IndicadorTotalTributos,
  JustificativaCancelamento,
  OpcaoSimplesNacional,
  RegimeApuracaoSimplesNacional,
  TipoTribISSQN,
  TomadorInput,
  ValoresInput,
} from 'open-nfse';
import { CancelarNfseRequest } from '../dto/cancelar-nfse.request';
import { CancelarNfseResponse } from '../dto/cancelar-nfse.response';
import { EmitirNfseRequest } from '../dto/emitir-nfse.request';
import { EmitirNfseResponse } from '../dto/emitir-nfse.response';
import { PostgresDpsCounterService } from './postgres-dps-counter.service';
import { PostgresRetryStoreService } from './postgres-retry-store.service';
import {
  SharedFiscalIssuer,
  SharedFiscalIssuerService,
} from './shared-fiscal-issuer.service';

type Ambiente = 1 | 2;

const CTRIBNAC_BENS_MOVEIS = '990401';
const DEFAULT_NBS_BENS_MOVEIS = '111026000';
const DEFAULT_IBS_CBS_CST = '000';
const DEFAULT_IBS_CBS_CLASS_TRIB = '000001';
const DEFAULT_IBS_CBS_CINDOP = '010101';

const CERTIFICATE_ERRORS = new Set([
  'CertificateError',
  'ExpiredCertificateError',
  'InvalidCertificateError',
  'InvalidCertificatePasswordError',
]);
const FISCAL_VALIDATION_ERRORS = new Set([
  'ReceitaRejectionError',
  'RuleViolationError',
  'ValidationError',
  'XsdValidationError',
  'InvalidCpfError',
  'InvalidCnpjError',
  'InvalidChaveAcessoError',
  'InvalidEventoPedidoIdParamError',
  'InvalidLayoutError',
]);
const TRANSIENT_ERRORS = new Set([
  'NetworkError',
  'ServerError',
  'TimeoutError',
  'TooManyRequestsError',
]);

interface NfseClientInstance {
  fetchByChave: (chave: string) => Promise<unknown>;
  emitir: (params: EmitirParams) => Promise<EmitirResult>;
  cancelar: (params: {
    chaveAcesso: string;
    autor: { CNPJ: string };
    cMotivo: JustificativaCancelamento;
    xMotivo: string;
  }) => Promise<CancelarResult>;
  close: () => Promise<void>;
}

interface OpenNfseModule {
  NfseClient: new (config: unknown) => NfseClientInstance;
  Ambiente: { Producao: Ambiente; ProducaoRestrita: Ambiente };
}

/**
 * Wrapper da biblioteca open-nfse (ESM) carregada via dynamic import.
 * Isola a lib terceira da camada de controllers, seguindo o padrao
 * NfeLibraryAdapter do costume-rental-nfe (Java).
 *
 * A inicializacao do NfseClient eh lazy: a app sobe mesmo sem certificado
 * (util para health checks e ambientes locais). O certificado so eh lido
 * na primeira chamada que de fato precisa da lib.
 */
@Injectable()
export class NfseClientService {
  private readonly logger = new Logger(NfseClientService.name);
  private client: NfseClientInstance | null = null;
  private clientVersion: string | null = null;
  private initializing: Promise<NfseClientInstance> | null = null;

  constructor(
    private readonly configService: ConfigService,
    private readonly dpsCounter: PostgresDpsCounterService,
    private readonly retryStore: PostgresRetryStoreService,
    private readonly issuerService: SharedFiscalIssuerService,
  ) {}

  async consultarNfse(chaveAcesso: string): Promise<unknown> {
    const issuer = await this.issuerService.getActive();
    const client = await this.getClient(issuer);
    return client.fetchByChave(chaveAcesso);
  }

  async emitirNfse(request: EmitirNfseRequest): Promise<EmitirNfseResponse> {
    const tomador = this.toTomador(request);
    try {
      const issuer = await this.issuerService.getActive();
      this.assertServiceCode(request, issuer);
      this.assertServiceDescription(request, issuer);
      const client = await this.getClient(issuer);
      const result = await client.emitir(
        this.toEmitirParams(request, issuer, tomador),
      );
      return this.toEmitirResponse(result, request.vServ, issuer.series);
    } catch (error: unknown) {
      throw this.mapEmissionError(error);
    }
  }

  /**
   * Cancela uma NFS-e autorizada via evento 101101. Rejeições permanentes da
   * Receita (ex.: prazo municipal de cancelamento expirado) viram HTTP 422
   * com o motivo — o frontend exibe a mensagem sem warning prévio.
   */
  async cancelarNfse(
    request: CancelarNfseRequest,
  ): Promise<CancelarNfseResponse> {
    try {
      const issuer = await this.issuerService.getActive();
      const client = await this.getClient(issuer);
      const result = await client.cancelar({
        chaveAcesso: request.chaveAcesso,
        autor: { CNPJ: issuer.cnpj },
        cMotivo: (request.cMotivo ?? '1') as JustificativaCancelamento,
        xMotivo: request.justificativa,
      });
      if (result.status === 'retry_pending') {
        return {
          status: 'PENDING',
          processingDate: result.pending.lastAttemptAt,
        };
      }
      const infEvento = result.evento.evento.infEvento;
      return {
        status: 'CANCELLED',
        cancelProtocol: infEvento.Id,
        cancelledAt: result.evento.dataHoraProcessamento,
        eventXml: result.evento.xmlEvento,
      };
    } catch (error: unknown) {
      throw this.mapEmissionError(error);
    }
  }

  private assertServiceCode(
    request: EmitirNfseRequest,
    issuer: SharedFiscalIssuer,
  ): void {
    const code = request.cTribNac ?? issuer.serviceCode;
    if (!code || !/^\d{6}$/.test(code)) {
      throw new UnprocessableEntityException(
        `Código de Tributação Nacional ausente. Esperado: 6 dígitos em sistema/cnpj ou no payload. Recebido: '${code}'.`,
      );
    }
  }

  private assertServiceDescription(
    request: EmitirNfseRequest,
    issuer: SharedFiscalIssuer,
  ): void {
    const descricao = request.descricaoServico ?? issuer.serviceDescription;
    if (!descricao || !descricao.trim()) {
      throw new UnprocessableEntityException(
        'Descrição do serviço ausente. Esperado: descrição no payload ou padrão no emitente (sistema/cnpj).',
      );
    }
  }

  private toEmitirParams(
    request: EmitirNfseRequest,
    issuer: SharedFiscalIssuer,
    tomador: TomadorInput | undefined,
  ): EmitirParams {
    const cTribNac = request.cTribNac ?? issuer.serviceCode;
    const ibsCbs = this.toIbsCbs(request, cTribNac);
    const rawNbs = request.cNBS ?? issuer.nbsCode;
    const cNBS =
      rawNbs?.replace(/\D/g, '') ||
      (cTribNac === CTRIBNAC_BENS_MOVEIS ? DEFAULT_NBS_BENS_MOVEIS : undefined);
    return {
      emitente: {
        cnpj: issuer.cnpj,
        codMunicipio: issuer.municipalityCode,
        // E0120: a IM do prestador só é enviada quando o emitente habilita o envio
        // (sistema/cnpj) — exige informações complementares do município no CNC NFS-e.
        ...(issuer.sendIm && issuer.municipalRegistration
          ? { inscricaoMunicipal: issuer.municipalRegistration }
          : {}),
        regime: {
          opSimpNac: issuer.simpleNationalOption,
          regApTribSN: issuer.simpleNationalAssessmentRegime,
          regEspTrib: issuer.specialTaxRegime,
        },
      },
      serie: issuer.series,
      servico: {
        cTribNac,
        cNBS,
        descricao: this.sanitizeTsString(
          (request.descricaoServico ?? issuer.serviceDescription)!,
        ),
        codMunicipioPrestacao:
          request.codigoMunicipioPrestacao ?? issuer.municipalityCode,
      },
      valores: this.toValores(request, issuer),
      tomador,
      ...(ibsCbs ? { ibsCbs } : {}),
    } as EmitirParams;
  }

  // E0963 (NT 009/2026): locação de bens móveis (99.04.01) exige o grupo
  // IBSCBS/bensMoveis. Os demais códigos 99.XX.XX proíbem bensMoveis (E0967).
  private toIbsCbs(
    request: EmitirNfseRequest,
    cTribNac: string,
  ): IbsCbsInputNt009 | undefined {
    if (cTribNac !== CTRIBNAC_BENS_MOVEIS) return undefined;
    const itens = request.bensMoveis;
    if (!itens || itens.length === 0) {
      throw new UnprocessableEntityException(
        'O grupo bensMoveis é obrigatório para cTribNac 990401 (E0963). Esperado: lista com ncm (8 dígitos), descricao e quantidade.',
      );
    }
    return {
      cIndOp: request.cIndOp ?? DEFAULT_IBS_CBS_CINDOP,
      classificacao: {
        CST: request.cstIbsCbs ?? DEFAULT_IBS_CBS_CST,
        cClassTrib: request.cClassTrib ?? DEFAULT_IBS_CBS_CLASS_TRIB,
      },
      bensMoveis: itens.map((item) => ({
        ncm: item.ncm,
        descricao: this.sanitizeTsString(item.descricao).slice(0, 150),
        quantidade: item.quantidade,
      })),
    };
  }

  /**
   * O tipo TSString do XSD nacional da NFS-e aceita apenas caracteres no
   * intervalo space-U+00FF ([!-ÿ]). Pontuação tipográfica comum (travessão,
   * aspas curvas, reticências) fica fora desse intervalo e derruba a emissão
   * com a rejeição genérica E1235 (falha de esquema XML) — por isso a troca
   * por equivalentes ASCII acontece aqui, não no caller.
   */
  private sanitizeTsString(value: string): string {
    return value
      .replace(/[–—]/g, '-')
      .replace(/[‘’]/g, "'")
      .replace(/[“”]/g, '"')
      .replace(/…/g, '...')
      .replace(/[^ -ÿ]/g, '')
      .trim();
  }

  private toValores(
    request: EmitirNfseRequest,
    issuer: SharedFiscalIssuer,
  ): ValoresInput {
    const semIncidencia = this.semIncidenciaIssqn(request, issuer);
    const valores: ValoresInput = {
      vServ: request.vServ,
      ...(semIncidencia ? { tribISSQN: '4' as TipoTribISSQN } : {}),
      ...this.aliquotaIss(request, issuer),
    };
    if (issuer.simpleNationalOption === ('2' as OpcaoSimplesNacional)) {
      return { ...valores, indTotTrib: '0' as IndicadorTotalTributos };
    }
    if (issuer.simpleNationalOption === ('3' as OpcaoSimplesNacional)) {
      return {
        ...valores,
        pTotTribSN: request.pTotTribSN ?? issuer.totalTaxRate ?? 0,
      };
    }
    const federal = request.pTotTribFed;
    const state = request.pTotTribEst;
    const municipal = request.pTotTribMun;
    if (federal == null || state == null || municipal == null) {
      throw new BadRequestException(
        'Tributos aproximados ausentes para emitente não optante. Esperado: pTotTribFed, pTotTribEst e pTotTribMun.',
      );
    }
    return {
      ...valores,
      pTotTrib: {
        pTotTribFed: federal,
        pTotTribEst: state,
        pTotTribMun: municipal,
      },
    };
  }

  // E0600/E0625: MEI e ME/EPP com ISSQN apurado pelo Simples Nacional
  // (regApTribSN=1, sem retenção nem benefício municipal de isenção/alíquota
  // diferenciada) não podem informar alíquota — ela é parametrizada pelo
  // Sistema Nacional. Emitir `undefined` omite o <pAliq> do XML; qualquer
  // valor definido (inclusive 0) serializa o campo e é rejeitado.
  // E0532 (NT 009/2026): serviços 99.XX.XX não têm incidência de ISSQN e o
  // Sistema Nacional só aceita tribISSQN='4' para eles — não há escolha do
  // operador, então a derivação é automática a partir do cTribNac vigente.
  private semIncidenciaIssqn(
    request: EmitirNfseRequest,
    issuer: SharedFiscalIssuer,
  ): boolean {
    const cTribNac = request.cTribNac ?? issuer.serviceCode;
    return cTribNac.startsWith('99');
  }

  private aliquotaIss(
    request: EmitirNfseRequest,
    issuer: SharedFiscalIssuer,
  ): { aliqIss?: number } {
    // E0602: tribISSQN 2/3/4 (imune/exportação/não-incidência) proíbe alíquota
    // — inclusive 0, que serializaria o <pAliq> e derrubaria a emissão.
    if (this.semIncidenciaIssqn(request, issuer)) return {};
    const mei = issuer.simpleNationalOption === ('2' as OpcaoSimplesNacional);
    const meEppSimples =
      issuer.simpleNationalOption === ('3' as OpcaoSimplesNacional) &&
      issuer.simpleNationalAssessmentRegime ===
        ('1' as RegimeApuracaoSimplesNacional);
    if (mei || meEppSimples) return {};
    const aliqIss = request.aliqIss ?? issuer.issRate;
    return aliqIss == null ? {} : { aliqIss };
  }

  private toTomador(request: EmitirNfseRequest): TomadorInput | undefined {
    if (!request.docTomador && !request.nomeTomador) {
      return undefined;
    }
    const documento = request.docTomador?.replace(/\D/g, '') ?? '';
    if (!request.nomeTomador || ![11, 14].includes(documento.length)) {
      throw new BadRequestException(
        `Tomador inválido: documento '${request.docTomador ?? ''}' deve ter 11 ou 14 dígitos e nome é obrigatório`,
      );
    }
    return {
      documento:
        documento.length === 11 ? { CPF: documento } : { CNPJ: documento },
      nome: request.nomeTomador,
      email: request.emailTomador,
    };
  }

  private toEmitirResponse(
    result: EmitirResult,
    serviceValue: number,
    series: string,
  ): EmitirNfseResponse {
    if (result.status === 'retry_pending') {
      return {
        status: 'PENDING',
        series,
        protocol: result.pending.idDps,
        processingDate: result.pending.lastAttemptAt,
        serviceValue,
      };
    }
    const info = result.nfse.nfse.infNFSe;
    return {
      status: 'AUTHORIZED',
      accessKey: result.nfse.chaveAcesso,
      invoiceNumber: Number(info.nNFSe),
      series,
      protocol: result.nfse.idDps,
      issueDate: info.DPS.infDPS.dhEmi,
      processingDate: result.nfse.dataHoraProcessamento,
      serviceValue,
      authorizedXml: result.nfse.xmlNfse,
    };
  }

  private mapEmissionError(error: unknown): HttpException {
    this.logEmissionError(error);
    if (error instanceof HttpException) return error;
    const name = error instanceof Error ? error.name : 'UnknownError';
    const message = error instanceof Error ? error.message : String(error);
    if (CERTIFICATE_ERRORS.has(name)) {
      return new ServiceUnavailableException(
        `Certificado fiscal indisponível: ${message}`,
      );
    }
    if (FISCAL_VALIDATION_ERRORS.has(name)) {
      return new UnprocessableEntityException(
        this.withReceitaDetails(error, message),
      );
    }
    if (TRANSIENT_ERRORS.has(name)) {
      return new ServiceUnavailableException(
        `Portal Nacional NFS-e indisponível: ${message}`,
      );
    }
    return new InternalServerErrorException(
      'Falha interna ao preparar a emissão da NFS-e. Consulte os logs do serviço.',
    );
  }

  /**
   * ReceitaRejectionError carrega `mensagens` com `complemento` — é lá que o
   * SEFIN detalha a violação exata do schema (ex.: "cvc-pattern-valid: ...").
   * Sem isso o operador vê apenas o genérico E1235 e não consegue corrigir.
   */
  private withReceitaDetails(error: unknown, message: string): string {
    const mensagens = (
      error as {
        mensagens?: readonly {
          codigo: string;
          descricao: string;
          complemento?: string;
        }[];
      }
    )?.mensagens;
    if (!mensagens || mensagens.length === 0) return message;
    const detalhes = mensagens
      .map((m) =>
        m.complemento
          ? `[${m.codigo}] ${m.descricao} — ${m.complemento}`
          : `[${m.codigo}] ${m.descricao}`,
      )
      .join(' | ');
    return `Rejeição da Receita: ${detalhes}`;
  }

  private logEmissionError(error: unknown): void {
    const name = error instanceof Error ? error.name : 'UnknownError';
    const message = error instanceof Error ? error.message : String(error);
    const trace = error instanceof Error ? error.stack : undefined;
    this.logger.error(`Falha na emissão NFS-e [${name}]: ${message}`, trace);
  }

  private async getClient(
    issuer: SharedFiscalIssuer,
  ): Promise<NfseClientInstance> {
    if (this.client && this.clientVersion === issuer.version)
      return this.client;
    if (this.initializing) return this.initializing;
    if (this.client) await this.client.close();
    this.initializing = this.initializeClient(issuer);
    try {
      this.client = await this.initializing;
      this.clientVersion = issuer.version;
      return this.client;
    } finally {
      this.initializing = null;
    }
  }

  private async initializeClient(
    issuer: SharedFiscalIssuer,
  ): Promise<NfseClientInstance> {
    const ambienteStr = this.configService.get<string>('NFSE_AMBIENTE', '2');
    const ambiente: Ambiente = ambienteStr === '1' ? 1 : 2;
    if (!existsSync(issuer.certificatePath)) {
      throw new ServiceUnavailableException(
        `Certificado não encontrado em '${issuer.certificatePath}'. Esperado: arquivo .pfx compartilhado com o serviço de NF-e.`,
      );
    }

    const openNfse = (await import('open-nfse')) as unknown as OpenNfseModule;
    const pfx = readFileSync(issuer.certificatePath);
    // Layout nt009 obrigatório: desde a virada em produção/homologação o Sistema
    // Nacional rejeita DPS no layout antigo com E1235 (finNFSe/cMotivoEmisTI
    // ausentes). NT 009/2026.
    const client = new openNfse.NfseClient({
      ambiente:
        ambiente === 1
          ? openNfse.Ambiente.Producao
          : openNfse.Ambiente.ProducaoRestrita,
      layout: 'nt009',
      certificado: { pfx, password: issuer.certificatePassword },
      dpsCounter: this.dpsCounter,
      retryStore: this.retryStore,
    });

    this.logger.log(
      `NfseClient inicializado para cnpj=${issuer.cnpj} (ambiente=${ambiente === 1 ? 'producao' : 'homologacao'})`,
    );
    return client;
  }
}
