const mongoose = require('mongoose');

const localizacaoSchema = new mongoose.Schema(
  {
    lat: { type: Number, required: true },
    lng: { type: Number, required: true },
    precisao: { type: Number, default: 0 },
  },
  { _id: false }
);

const ocorrenciaSchema = new mongoose.Schema(
  {
    id: { type: String, required: true, unique: true },
    categoria: {
      type: String,
      required: true,
      enum: ['buraco', 'semaforo', 'iluminacao', 'sinalizacao', 'outro'],
    },
    descricao: { type: String, required: true },
    localizacao: { type: localizacaoSchema, required: true },
    temFotografia: { type: Boolean, default: false },
    estado: {
      type: String,
      required: true,
      enum: ['aberta', 'em-resolucao', 'resolvida'],
      default: 'aberta',
    },
    comunicacoes: { type: Number, required: true, default: 1, min: 1 },
    criadaEm: { type: String, required: true },
    atualizadaEm: { type: String, required: true },
    versao: { type: Number, required: true, default: 0 },
    cidadaos: { type: [String], default: [] },
  },
  {
    versionKey: false,
    toJSON: {
      transform(_doc, ret) {
        delete ret._id;
        delete ret.cidadaos;
        return ret;
      },
    },
  }
);

ocorrenciaSchema.index({ categoria: 1, estado: 1 });
ocorrenciaSchema.index({ cidadaos: 1, versao: 1 });

const fotografiaSchema = new mongoose.Schema(
  {
    ocorrenciaId: { type: String, required: true, unique: true },
    dados: { type: Buffer, required: true },
  },
  { versionKey: false }
);

const chaveIdempotenciaSchema = new mongoose.Schema(
  {
    cidadao: { type: String, required: true },
    chave: { type: String, required: true },
    corpoCanonico: { type: String, required: true },
    status: { type: Number, required: true },
    resposta: { type: mongoose.Schema.Types.Mixed, required: true },
    location: { type: String, default: null },
    criadaEm: { type: Date, default: Date.now },
  },
  { versionKey: false }
);

chaveIdempotenciaSchema.index({ cidadao: 1, chave: 1 }, { unique: true });
chaveIdempotenciaSchema.index({ criadaEm: 1 }, { expireAfterSeconds: 24 * 60 * 60 });

const contadorSchema = new mongoose.Schema(
  {
    _id: { type: String, required: true },
    valor: { type: Number, required: true, default: 0 },
  },
  { versionKey: false }
);

const Ocorrencia = mongoose.model('Ocorrencia', ocorrenciaSchema);
const Fotografia = mongoose.model('Fotografia', fotografiaSchema);
const ChaveIdempotencia = mongoose.model('ChaveIdempotencia', chaveIdempotenciaSchema);
const Contador = mongoose.model('Contador', contadorSchema);

module.exports = {
  Ocorrencia,
  Fotografia,
  ChaveIdempotencia,
  Contador,
};
