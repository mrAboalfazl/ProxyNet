import { Module } from '@nestjs/common';
import { GatewayController } from './gateway.controller';
import { GatewayService } from './gateway.service';
import { ProxyCredentialsModule } from '../proxy-credentials/proxy-credentials.module';
import { RoutingModule } from '../routing/routing.module';
import { UpstreamsModule } from '../upstreams/upstreams.module';

@Module({
  imports: [ProxyCredentialsModule, RoutingModule, UpstreamsModule],
  providers: [GatewayService],
  controllers: [GatewayController],
})
export class GatewayModule {}
