import { BadRequestException, Body, Controller, Delete, Get, Param, ParseUUIDPipe, Patch, Post,
  Query, Res, StreamableFile, UploadedFile, UseGuards, UseInterceptors } from '@nestjs/common';
import { FileInterceptor } from '@nestjs/platform-express';
import type { Response } from 'express';
import { unlink } from 'node:fs/promises';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { CurrentUser } from '../auth/decorators/current-user.decorator';
import type { AuthUser } from '../auth/interfaces/auth-user.interface';
import { DocumentsService } from './documents.service';
import { CreateDocumentDto } from './dto/create-document.dto';
import { UpdateDocumentDto } from './dto/update-document.dto';
import { QueryDocumentsDto } from './dto/query-documents.dto';
import { DocumentDirection } from './dto/document-direction.enum';
import { multerOptions, openStoredFile } from './file-storage';
import { TaskSecurityService, type TaskActor } from '../tasks/security/task-security.service';

@Controller('documents')
@UseGuards(JwtAuthGuard)
export class DocumentsController {
  constructor(
    private readonly service: DocumentsService,
    private readonly security: TaskSecurityService,
  ) {}

  private async actor(user: AuthUser, file?: Express.Multer.File) {
    try {
      return await this.security.actor(user);
    } catch (error) {
      if (file) {
        await unlink(file.path).catch((cleanupError: NodeJS.ErrnoException) => {
          if (cleanupError.code !== 'ENOENT') throw cleanupError;
        });
      }
      throw error;
    }
  }

  @Post()
  @UseInterceptors(FileInterceptor('file', multerOptions))
  create(
    @CurrentUser() user: AuthUser,
    @Body() dto: CreateDocumentDto,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    return this.actor(user, file).then((actor) => this.service.create(actor, dto, file));
  }

  @Get()
  list(@CurrentUser() user: AuthUser, @Query() query: QueryDocumentsDto) {
    return this.actor(user).then((actor) => this.service.list(query, actor));
  }

  @Get('inbox')
  inbox(@CurrentUser() user: AuthUser, @Query() query: QueryDocumentsDto) {
    return this.actor(user).then((actor) =>
      this.service.list(query, actor, DocumentDirection.INCOMING),
    );
  }

  @Get('outbox')
  outbox(@CurrentUser() user: AuthUser, @Query() query: QueryDocumentsDto) {
    return this.actor(user).then((actor) =>
      this.service.list(query, actor, DocumentDirection.OUTGOING),
    );
  }

  @Get('statistics/by-field')
  statisticsByField(@CurrentUser() user: AuthUser) {
    return this.actor(user).then((actor) => this.service.statisticsByField(actor));
  }

  @Get(':id')
  get(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.actor(user).then((actor) => this.service.get(id, actor));
  }

  @Patch(':id')
  update(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: UpdateDocumentDto,
  ) {
    return this.actor(user).then((actor) => this.service.update(id, dto, actor));
  }

  @Post(':id/file')
  @UseInterceptors(FileInterceptor('file', multerOptions))
  replaceFile(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @UploadedFile() file?: Express.Multer.File,
  ) {
    if (!file) throw new BadRequestException('Missing file');
    return this.actor(user, file).then((actor) => this.service.replaceFile(id, file, actor));
  }

  @Get(':id/file')
  preview(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.actor(user).then((actor) => this.stream(id, res, false, actor));
  }

  @Get(':id/download')
  download(
    @CurrentUser() user: AuthUser,
    @Param('id', ParseUUIDPipe) id: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    return this.actor(user).then((actor) => this.stream(id, res, true, actor));
  }

  private async stream(
    id: string,
    res: Response,
    download: boolean,
    actor: TaskActor,
  ): Promise<StreamableFile> {
    const doc = await this.service.get(id, actor);
    if (!doc.storageKey || !doc.mimeType) throw new BadRequestException('Document has no file');
    const { stream, length } = await openStoredFile(doc.storageKey);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', 'private, no-store');
    const mode = download ? 'attachment' : 'inline';
    const filename = encodeURIComponent(doc.fileName ?? 'document');
    res.setHeader('Content-Disposition', `${mode}; filename="document"; filename*=UTF-8''${filename}`);
    return new StreamableFile(stream, { type: doc.mimeType, length });
  }

  @Delete(':id')
  delete(@CurrentUser() user: AuthUser, @Param('id', ParseUUIDPipe) id: string) {
    return this.actor(user).then((actor) => this.service.delete(id, actor));
  }
}
