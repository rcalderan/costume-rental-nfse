import { ConfigService } from '@nestjs/config';
import type { EmitirParams, EmitirResult } from 'open-nfse';
import { CancelarNfseRequest } from '../dto/cancelar-nfse.request';
import { EmitirNfseRequest } from '../dto/emitir-nfse.request';
import { NfseClientService } from './nfse-client.service';
import { PostgresDpsCounterService } from './postgres-dps-counter.service';
import { PostgresRetryStoreService } from './postgres-retry-store.service';
import {
  SharedFiscalIssuer,
  SharedFiscalIssuerService,
} from './shared-fiscal-issuer.service';

const sharedIssuer = {
  version: 'issuer-1:2026-09-15T10:00:00.000Z',
  cnpj: '08299621000120',
  municipalRegistration: '51197',
  municipalityCode: '3548906',
  certificatePath: '/certs/missing.pfx',
  certificatePassword: 'secret',
  series: '1',
  simpleNationalOption: '3',
  simpleNationalAssessmentRegime: '1',
  specialTaxRegime: '0',
  serviceCode: '010101',
  nbsCode: '10101',
  serviceDescription: 'Locação de trajes',
  issRate: 2.5,
  totalTaxRate: 6,
  sendIm: false,
} as SharedFiscalIssuer;

class EmptyNfseConfig {
  get<T>(_key: string, fallback?: T): T | undefined {
    return fallback;
  }
}

class FakeSharedFiscalIssuerService {
  constructor(private readonly issuer: SharedFiscalIssuer = sharedIssuer) {}

  getActive(): Promise<SharedFiscalIssuer> {
    return Promise.resolve(this.issuer);
  }
}

class FakeNfseClient {
  emitted?: EmitirParams;
  cancelParams?: Record<string, unknown>;

  constructor(
    private readonly result: EmitirResult | Error,
    private readonly cancelResult?: unknown,
  ) {}

  emitir(params: EmitirParams): Promise<EmitirResult> {
    this.emitted = params;
    if (this.result instanceof Error) return Promise.reject(this.result);
    return Promise.resolve(this.result);
  }

  fetchByChave(): Promise<unknown> {
    return Promise.resolve({});
  }

  cancelar(params: Record<string, unknown>): Promise<unknown> {
    this.cancelParams = params;
    if (this.cancelResult instanceof Error)
      return Promise.reject(this.cancelResult);
    return Promise.resolve(this.cancelResult ?? cancelledResult);
  }

  close(): Promise<void> {
    return Promise.resolve();
  }
}

const cancelledResult = {
  status: 'ok',
  evento: {
    xmlEvento: '<eventoCanc/>',
    dataHoraProcessamento: new Date('2026-09-13T16:00:00Z'),
    evento: {
      infEvento: { Id: 'EV101101000001' },
    },
  },
};

const retryCancelResult = {
  status: 'retry_pending',
  pending: { lastAttemptAt: new Date('2026-09-13T15:30:00Z') },
};

const authorizedResult = {
  status: 'ok',
  nfse: {
    chaveAcesso: '12345678901234567890123456789012345678901234567890',
    idDps: 'DPS354890608299621000120001000000000000001',
    xmlNfse: '<NFSe/>',
    alertas: [],
    tipoAmbiente: 2,
    versaoAplicativo: 'test',
    dataHoraProcessamento: new Date('2026-09-13T15:00:01Z'),
    nfse: {
      infNFSe: {
        nNFSe: '123',
        DPS: { infDPS: { dhEmi: new Date('2026-09-13T15:00:00Z') } },
      },
    },
  },
} as unknown as EmitirResult;

function createService(
  fakeClient?: FakeNfseClient,
  issuer: SharedFiscalIssuer = sharedIssuer,
): NfseClientService {
  const service = new NfseClientService(
    new EmptyNfseConfig() as unknown as ConfigService,
    {} as PostgresDpsCounterService,
    {} as PostgresRetryStoreService,
    new FakeSharedFiscalIssuerService(issuer) as SharedFiscalIssuerService,
  );
  if (fakeClient) {
    Reflect.set(service, 'client', fakeClient);
    Reflect.set(service, 'clientVersion', sharedIssuer.version);
  }
  return service;
}

function namedError(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

function buildRequest(): EmitirNfseRequest {
  return Object.assign(new EmitirNfseRequest(), {
    cTribNac: '010101',
    descricaoServico: 'Serviço de teste',
    codigoMunicipioPrestacao: '3548906',
    vServ: 800,
    aliqIss: 0,
    pTotTribSN: 6,
    nomeTomador: 'Maria Souza',
    docTomador: '987.654.321-00',
    emailTomador: 'maria@example.com',
  });
}

describe('NfseClientService', () => {
  it('converte o contrato HTTP para EmitirParams e normaliza a autorização', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);

    const response = await service.emitirNfse(buildRequest());

    expect(fakeClient.emitted).toMatchObject({
      emitente: {
        cnpj: '08299621000120',
        codMunicipio: '3548906',
        regime: { opSimpNac: '3', regApTribSN: '1', regEspTrib: '0' },
      },
      serie: '1',
      servico: {
        cTribNac: '010101',
        descricao: 'Serviço de teste',
        codMunicipioPrestacao: '3548906',
      },
      valores: { vServ: 800, pTotTribSN: 6 },
      tomador: {
        documento: { CPF: '98765432100' },
        nome: 'Maria Souza',
        email: 'maria@example.com',
      },
    });
    expect(fakeClient.emitted?.valores).not.toHaveProperty('aliqIss');
    expect(response).toEqual({
      status: 'AUTHORIZED',
      accessKey: '12345678901234567890123456789012345678901234567890',
      invoiceNumber: 123,
      series: '1',
      protocol: 'DPS354890608299621000120001000000000000001',
      issueDate: new Date('2026-09-13T15:00:00Z'),
      processingDate: new Date('2026-09-13T15:00:01Z'),
      serviceValue: 800,
      authorizedXml: '<NFSe/>',
    });
  });

  it('rejeita tomador sem CPF ou CNPJ antes de inicializar o certificado', async () => {
    const service = createService();
    const request = Object.assign(buildRequest(), {
      nomeTomador: 'JULIA JOIA BOIX',
      docTomador: undefined,
    });

    await expect(service.emitirNfse(request)).rejects.toMatchObject({
      status: 400,
    });
  });

  it('omite a IM do prestador quando o emitente não habilita o envio (sendIm=false)', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient, {
      ...sharedIssuer,
      sendIm: false,
    });

    await service.emitirNfse(buildRequest());

    expect(fakeClient.emitted?.emitente).not.toHaveProperty(
      'inscricaoMunicipal',
    );
  });

  // E0625: ME/EPP com ISSQN apurado pelo Simples não pode informar alíquota.
  it('omite a alíquota de ISS para ME/EPP apurado pelo Simples Nacional', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);

    await service.emitirNfse(buildRequest());

    expect(fakeClient.emitted?.valores).not.toHaveProperty('aliqIss');
  });

  it('envia a alíquota de ISS quando o emitente não é optante do Simples', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient, {
      ...sharedIssuer,
      simpleNationalOption: '1',
      simpleNationalAssessmentRegime: '0',
    });
    const request = Object.assign(buildRequest(), {
      aliqIss: 2.5,
      pTotTribSN: undefined,
      pTotTribFed: 8,
      pTotTribEst: 3,
      pTotTribMun: 1.5,
    });

    await service.emitirNfse(request);

    expect(fakeClient.emitted?.valores).toMatchObject({
      aliqIss: 2.5,
      pTotTrib: { pTotTribFed: 8, pTotTribEst: 3, pTotTribMun: 1.5 },
    });
  });

  // E0532 (NT 009/2026): serviços 99.XX.XX não têm incidência de ISSQN —
  // tribISSQN='4' é o único valor aceito e E0602 proíbe alíquota nesse caso.
  it('emite tribISSQN=4 e omite a alíquota para serviço 99.XX.XX (não incidência)', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);
    const request = Object.assign(buildRequest(), { cTribNac: '990101' });

    await service.emitirNfse(request);

    expect(fakeClient.emitted?.valores).toMatchObject({ tribISSQN: '4' });
    expect(fakeClient.emitted?.valores).not.toHaveProperty('aliqIss');
  });

  it('deriva a não incidência do cTribNac do emitente quando o payload não informa', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient, {
      ...sharedIssuer,
      serviceCode: '990301',
    });
    const request = Object.assign(buildRequest(), { cTribNac: undefined });

    await service.emitirNfse(request);

    expect(fakeClient.emitted?.valores).toMatchObject({ tribISSQN: '4' });
  });

  it('não envia tribISSQN para serviço tributável fora da faixa 99.XX.XX', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);

    await service.emitirNfse(buildRequest());

    expect(fakeClient.emitted?.valores).not.toHaveProperty('tribISSQN');
    expect(fakeClient.emitted).not.toHaveProperty('ibsCbs');
  });

  // E0963 (NT 009/2026): 99.04.01 exige IBSCBS/bensMoveis com NCM, descrição e quantidade.
  it('envia grupo ibsCbs com bensMoveis e defaults oficiais para cTribNac 990401', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient, {
      ...sharedIssuer,
      serviceCode: '990401',
      nbsCode: undefined,
    });
    const request = Object.assign(buildRequest(), {
      cTribNac: undefined,
      bensMoveis: [
        {
          ncm: '95059000',
          descricao: 'Fantasia Homem-Aranha — tam M',
          quantidade: '1',
        },
      ],
    });

    await service.emitirNfse(request);

    expect(fakeClient.emitted?.servico.cNBS).toBe('111026000');
    expect(fakeClient.emitted?.valores).toMatchObject({ tribISSQN: '4' });
    expect(fakeClient.emitted?.valores).not.toHaveProperty('aliqIss');
    expect(fakeClient.emitted).toMatchObject({
      ibsCbs: {
        cIndOp: '010101',
        classificacao: { CST: '000', cClassTrib: '000001' },
        bensMoveis: [
          {
            ncm: '95059000',
            descricao: 'Fantasia Homem-Aranha - tam M',
            quantidade: '1',
          },
        ],
      },
    });
  });

  it('rejeita com 422 emissão 990401 sem bensMoveis (E0963)', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);
    const request = Object.assign(buildRequest(), { cTribNac: '990401' });

    await expect(service.emitirNfse(request)).rejects.toMatchObject({
      status: 422,
    });
  });

  it('permite sobrescrever CST, cClassTrib e cIndOp no payload para 990401', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);
    const request = Object.assign(buildRequest(), {
      cTribNac: '990401',
      cNBS: '1.1102.60.00',
      cstIbsCbs: '000',
      cClassTrib: '000001',
      cIndOp: '010103',
      bensMoveis: [{ ncm: '62031200', descricao: 'Terno', quantidade: '2' }],
    });

    await service.emitirNfse(request);

    expect(fakeClient.emitted?.servico.cNBS).toBe('111026000');
    expect(fakeClient.emitted).toMatchObject({
      ibsCbs: {
        cIndOp: '010103',
        classificacao: { CST: '000', cClassTrib: '000001' },
        bensMoveis: [{ ncm: '62031200', descricao: 'Terno', quantidade: '2' }],
      },
    });
  });

  it('envia a IM do prestador quando o emitente habilita o envio (sendIm=true)', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient, {
      ...sharedIssuer,
      sendIm: true,
    });

    await service.emitirNfse(buildRequest());

    expect(fakeClient.emitted?.emitente).toMatchObject({
      inscricaoMunicipal: '51197',
    });
  });

  it('retorna 503 quando o certificado compartilhado não está montado', async () => {
    const promise = createService().emitirNfse(buildRequest());

    await expect(promise).rejects.toMatchObject({ status: 503 });
    await expect(promise).rejects.toThrow('/certs/missing.pfx');
  });

  it('retorna 503 quando o certificado está indisponível', async () => {
    const service = createService(
      new FakeNfseClient(
        namedError('InvalidCertificatePasswordError', 'Senha incorreta'),
      ),
    );

    await expect(service.emitirNfse(buildRequest())).rejects.toMatchObject({
      status: 503,
    });
  });

  it('retorna 422 quando a Receita rejeita os dados fiscais', async () => {
    const service = createService(
      new FakeNfseClient(
        namedError('ReceitaRejectionError', 'Código tributário inválido'),
      ),
    );

    await expect(service.emitirNfse(buildRequest())).rejects.toMatchObject({
      status: 422,
    });
  });

  it('retorna 422 quando o CPF do tomador falha na validação de dígitos', async () => {
    const service = createService(
      new FakeNfseClient(
        namedError(
          'InvalidCpfError',
          'CPF "12345678901" dígitos verificadores não conferem',
        ),
      ),
    );

    await expect(service.emitirNfse(buildRequest())).rejects.toMatchObject({
      status: 422,
    });
  });

  it('normaliza pontuação tipográfica fora do range TSString da NFS-e (E1235)', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);
    const request = Object.assign(buildRequest(), {
      descricaoServico: 'Locação de roupas — Contrato 201206-1, “parcela” 1…',
    });

    await service.emitirNfse(request);

    expect(fakeClient.emitted?.servico.descricao).toBe(
      'Locação de roupas - Contrato 201206-1, "parcela" 1...',
    );
  });

  it('preserva acentos Latin-1 válidos na descrição do serviço', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);
    const request = Object.assign(buildRequest(), {
      descricaoServico: 'Serviço de Locação de Roupas — Ítália ção',
    });

    await service.emitirNfse(request);

    expect(fakeClient.emitted?.servico.descricao).toBe(
      'Serviço de Locação de Roupas - Ítália ção',
    );
  });

  it('cancela montando CancelarParams com autor do emitente e motivo padrão', async () => {
    const fakeClient = new FakeNfseClient(authorizedResult);
    const service = createService(fakeClient);
    const request = Object.assign(new CancelarNfseRequest(), {
      chaveAcesso: '12345678901234567890123456789012345678901234567890',
      justificativa: 'Desistência do contrato de locação',
    });

    const response = await service.cancelarNfse(request);

    expect(fakeClient.cancelParams).toEqual({
      chaveAcesso: '12345678901234567890123456789012345678901234567890',
      autor: { CNPJ: '08299621000120' },
      cMotivo: '1',
      xMotivo: 'Desistência do contrato de locação',
    });
    expect(response).toEqual({
      status: 'CANCELLED',
      cancelProtocol: 'EV101101000001',
      cancelledAt: new Date('2026-09-13T16:00:00Z'),
      eventXml: '<eventoCanc/>',
    });
  });

  it('retorna 422 quando a Receita rejeita o cancelamento (prazo expirado)', async () => {
    const service = createService(
      new FakeNfseClient(
        authorizedResult,
        namedError('ReceitaRejectionError', 'Prazo de cancelamento expirado'),
      ),
    );
    const request = Object.assign(new CancelarNfseRequest(), {
      chaveAcesso: '12345678901234567890123456789012345678901234567890',
      justificativa: 'Desistência do contrato de locação',
    });

    await expect(service.cancelarNfse(request)).rejects.toMatchObject({
      status: 422,
    });
  });

  it('retorna PENDING quando o cancelamento fica pendente de retry', async () => {
    const service = createService(
      new FakeNfseClient(authorizedResult, retryCancelResult),
    );
    const request = Object.assign(new CancelarNfseRequest(), {
      chaveAcesso: '12345678901234567890123456789012345678901234567890',
      justificativa: 'Desistência do contrato de locação',
    });

    await expect(service.cancelarNfse(request)).resolves.toEqual({
      status: 'PENDING',
      processingDate: new Date('2026-09-13T15:30:00Z'),
    });
  });
});
