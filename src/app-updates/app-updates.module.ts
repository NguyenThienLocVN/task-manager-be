import { Module } from '@nestjs/common';
import { JwtModule } from '@nestjs/jwt';
import { TypeOrmModule } from '@nestjs/typeorm';
import { JwtAuthGuard } from '../auth/guards/jwt-auth.guard';
import { AppUpdate } from './app-update.entity';
import { AppUpdatesController } from './app-updates.controller';
import { AppUpdatesService } from './app-updates.service';

@Module({
  imports: [TypeOrmModule.forFeature([AppUpdate]), JwtModule.register({})],
  controllers: [AppUpdatesController],
  providers: [AppUpdatesService, JwtAuthGuard],
})
export class AppUpdatesModule {}
